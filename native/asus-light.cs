// Помощник для подсветки ASUS. Живёт в отдельном процессе: модули ASUS иногда падают
// и не должны ронять программу. Запуск: asus-light.exe usb | sdk
//   usb - материнская плата и её разъёмы, напрямую через USB-контроллер AURA
//   sdk - видеокарта, мышь, клавиатура через ASUS Aura SDK
// Ввод, по строке: "<id> <RRGGBB> [<RRGGBB> ...]"; несколько цветов - зоны слева направо. Конец ввода - вернуть управление и выйти.
// Вывод: "@device <id> <число светодиодов>", "@ready", "@error <текст>",
// "@missing <id>" - служба ASUS устройство знает, а SDK не показал; тогда выходим, если не указан ключ any. Прочие строки пишут модули ASUS.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

abstract class Light {
    public string Id;
    public int Count;
    public abstract void Show(uint[] zones);

    // Цвет в точке at (0-1) с плавным переходом между зонами.
    protected static uint Blend(uint[] zones, double at) {
        double place = Math.Max(0, Math.Min(zones.Length - 1, at * zones.Length - 0.5));
        int i = Math.Min((int)place, Math.Max(0, zones.Length - 2)), next = Math.Min(i + 1, zones.Length - 1);
        double part = place - i;
        uint result = 0;
        for (int shift = 0; shift < 24; shift += 8) {
            double a = zones[i] >> shift & 255, b = zones[next] >> shift & 255;
            result |= (uint)Math.Round(a + (b - a) * part) << shift;
        }
        return result;
    }
}

class UsbLight : Light {
    readonly AuraUsb usb;
    readonly int channel;
    bool direct;

    public UsbLight(AuraUsb usb, int channel, int count) {
        this.usb = usb;
        this.channel = channel;
        Count = count;
        Id = channel < 0 ? "asus-board" : "asus-header" + (channel + 1);
    }

    public override void Show(uint[] zones) {
        if (!direct) usb.Direct(channel);
        direct = true;
        var colors = new uint[Count];
        for (int i = 0; i < Count; i++) colors[i] = Blend(zones, (i + 0.5) / Count);
        usb.Colors(channel, colors);
    }
}

class SdkLight : Light {
    readonly object device;
    readonly int width;
    readonly List<object> leds = new List<object>();

    public SdkLight(string id, object device) {
        this.device = device;
        Id = id;
        var lights = Com.Get(device, "Lights");
        Count = Convert.ToInt32(Com.Get(lights, "Count"));
        width = Math.Max(1, Convert.ToInt32(Com.Get(device, "Width")));
        for (int i = 0; i < Count; i++) leds.Add(Com.Get(lights, "Item", i));
    }

    public override void Show(uint[] zones) {
        for (int i = 0; i < Count; i++) Com.Set(leds[i], "Color", Blend(zones, (i % width + 0.5) / width));
        Com.Call(device, "Apply");
    }
}

static class Com {
    static object Invoke(object target, string name, BindingFlags flags, object[] args) {
        try {
            return target.GetType().InvokeMember(name, flags, null, target, args);
        } catch (TargetInvocationException e) {
            throw e.InnerException ?? e;
        }
    }
    public static object Get(object target, string name, params object[] args) {
        return Invoke(target, name, BindingFlags.GetProperty | BindingFlags.InvokeMethod, args);
    }
    public static object Call(object target, string name, params object[] args) {
        return Invoke(target, name, BindingFlags.InvokeMethod, args);
    }
    public static void Set(object target, string name, object value) {
        Invoke(target, name, BindingFlags.SetProperty, new[] {value});
    }
}

static class Program {
    const int UsbRefresh = 2000;   // мс: повторяем цвет, если Armoury Crate его перебила
    static readonly object gate = new object();
    static readonly Dictionary<string, string> wanted = new Dictionary<string, string>();
    static readonly AutoResetEvent wake = new AutoResetEvent(false);
    static volatile bool closing;
    static TextWriter output;

    static void Say(string text) {
        lock (output) { output.Write("\n@" + text + "\n"); output.Flush(); }   // модули ASUS могли не закончить строку
    }

    // Храним только последний цвет: медленная клавиатура пропускает лишние кадры, а не копит их.
    static void Read() {
        string line;
        while ((line = Console.In.ReadLine()) != null) {
            if (!Regex.IsMatch(line, "^[a-z0-9-]+( [0-9a-f]{6}){1,32}$")) continue;
            var space = line.IndexOf(' ');
            lock (gate) wanted[line.Substring(0, space)] = line.Substring(space + 1);
            wake.Set();
        }
        closing = true;
        wake.Set();
    }

    static uint[] Parse(string colors) {
        return Array.ConvertAll(colors.Split(' '), text => {
            uint rgb = Convert.ToUInt32(text, 16);
            return (rgb >> 16 & 255) | (rgb & 0xFF00) | (rgb & 255) << 16;
        });
    }

    // Что подключено по данным службы ASUS: SDK иногда пропускает устройства.
    static List<string> Expected() {
        var ids = new List<string>();
        try {
            var service = Activator.CreateInstance(Type.GetTypeFromProgID("AsRogAuraService.ServiceMediator.1"));
            var xml = Convert.ToString(Com.Call(service, "get_QueryAllDevice"));
            if (xml.Contains("<type>VGA card</type>")) ids.Add("asus-vga");
            if (xml.Contains("<type>Keyboard</type>")) ids.Add("asus-keyboard");
            if (xml.Contains("<type>Mouse</type>")) ids.Add("asus-mouse");
        } catch (Exception) { }   // без службы просто берём, что нашлось
        return ids;
    }

    static List<Light> FindUsb() {
        var usb = new AuraUsb();
        if (usb.Table == null) throw new Exception("USB-контроллер подсветки не ответил");
        var lights = new List<Light>();
        if (usb.BoardLeds > 0) lights.Add(new UsbLight(usb, -1, usb.BoardLeds));
        for (int i = 0; i < usb.Strips; i++) lights.Add(new UsbLight(usb, i, 120));
        return lights;
    }

    static List<Light> FindSdk(out object sdk, bool any) {
        var type = Type.GetTypeFromProgID("aura.sdk.1");
        if (type == null) throw new Exception("ASUS Aura SDK не установлен");
        sdk = Activator.CreateInstance(type);
        var expected = Expected();
        for (int attempt = 1; ; attempt++) {
            var lights = List(sdk);
            var missing = expected.FindAll(id => !lights.Exists(l => l.Id == id));
            if (missing.Count == 0 || closing) return lights;
            if (attempt < 5) { Thread.Sleep(2000); continue; }
            foreach (var id in missing) Say("missing " + id);
            if (any) return lights;
            throw new Exception("SDK показал не все устройства, ищу заново");
        }
    }

    static List<Light> List(object sdk) {
        var all = Com.Call(sdk, "Enumerate", 0u);
        var lights = new List<Light>();
        for (int i = 0, n = Convert.ToInt32(Com.Get(all, "Count")); i < n; i++) {
            var device = Com.Get(all, "Item", i);
            if (Convert.ToString(Com.Get(device, "Name")).StartsWith("WindowsLighting")) continue;   // дубли, цвет не меняют
            string id;
            switch (Convert.ToInt64(Com.Get(device, "Type")) & 0xFF000) {
                case 0x20000: id = "asus-vga"; break;
                case 0x80000: id = "asus-keyboard"; break;
                case 0x90000: id = "asus-mouse"; break;
                default: continue;   // память и монитор не трогаем, плату ведёт режим usb
            }
            if (lights.Exists(l => l.Id == id)) id += "-" + i;
            lights.Add(new SdkLight(id, device));
        }
        return lights;
    }

    static void Run(bool usbMode, bool any) {
        object sdk = null;
        var lights = usbMode ? FindUsb() : FindSdk(out sdk, any);
        foreach (var light in lights) Say("device " + light.Id + " " + light.Count);
        Say("ready");

        bool held = false;
        var shown = new Dictionary<string, string>();
        try {
            while (!closing) {
                bool signalled = wake.WaitOne(usbMode ? UsbRefresh : Timeout.Infinite);
                foreach (var light in lights) {
                    if (closing) break;
                    string color, old;
                    lock (gate) if (!wanted.TryGetValue(light.Id, out color)) continue;
                    if (signalled && shown.TryGetValue(light.Id, out old) && old == color) continue;
                    if (sdk != null && !held) { Com.Call(sdk, "SwitchMode"); held = true; }
                    light.Show(Parse(color));
                    shown[light.Id] = color;
                }
            }
        } finally {
            if (held) Com.Call(sdk, "ReleaseControl", 0u);   // бывает до двух минут
        }
    }

    [STAThread]
    static void Main(string[] args) {
        Start(args);
        output.Flush();
        Process.GetCurrentProcess().Kill();   // обычный выход может зависнуть в чужих модулях и в открытом HID
    }

    static void Start(string[] args) {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        var mode = args.Length > 0 ? args[0] : "";
        if (mode != "usb" && mode != "sdk") return;
        new Thread(Read) {IsBackground = true}.Start();
        // Прошлый помощник мог ещё не вернуть управление: ждём его.
        using (var single = new Mutex(false, "SmartHomeAmbilight-" + mode)) {
            try {
                while (!single.WaitOne(200)) if (closing) return;
            } catch (AbandonedMutexException) { }
            try {
                Run(mode == "usb", args.Length > 1 && args[1] == "any");
            } catch (Exception e) {
                Say("error " + e.Message.Replace('\n', ' ').Replace('\r', ' '));
            } finally {
                single.ReleaseMutex();
            }
        }
    }
}

// USB-контроллер подсветки на платах ASUS (0b05:19af). Протокол описан в проекте OpenRGB.
public class AuraUsb:IDisposable{
 [StructLayout(LayoutKind.Sequential)]struct DID{public int cb;public Guid g;public int f;public IntPtr r;}
 [StructLayout(LayoutKind.Sequential)]struct CAPS{public ushort Usage,UsagePage,In,Out,Feat;[MarshalAs(UnmanagedType.ByValArray,SizeConst=17)]public ushort[] r;public ushort a,b,c,d,e,f,g,h,i,j;}
 [DllImport("hid.dll")]static extern void HidD_GetHidGuid(out Guid g);
 [DllImport("hid.dll")]static extern bool HidD_GetPreparsedData(SafeFileHandle h,out IntPtr p);
 [DllImport("hid.dll")]static extern bool HidD_FreePreparsedData(IntPtr p);
 [DllImport("hid.dll")]static extern int HidP_GetCaps(IntPtr p,out CAPS c);
 [DllImport("setupapi.dll",CharSet=CharSet.Unicode)]static extern IntPtr SetupDiGetClassDevs(ref Guid g,string e,IntPtr w,int f);
 [DllImport("setupapi.dll")]static extern bool SetupDiEnumDeviceInterfaces(IntPtr s,IntPtr d,ref Guid g,int i,ref DID o);
 [DllImport("setupapi.dll",CharSet=CharSet.Unicode)]static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s,ref DID d,IntPtr b,int n,out int need,IntPtr x);
 [DllImport("setupapi.dll")]static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern SafeFileHandle CreateFile(string n,uint a,int s,IntPtr p,int c,uint f,IntPtr t);
 FileStream io;int inLen,outLen;public string Info="";public string Firmware="";public byte[] Table;
 static List<string> Paths(){var l=new List<string>();Guid g;HidD_GetHidGuid(out g);var s=SetupDiGetClassDevs(ref g,null,IntPtr.Zero,0x12);var d=new DID();d.cb=Marshal.SizeOf(typeof(DID));
  for(int i=0;SetupDiEnumDeviceInterfaces(s,IntPtr.Zero,ref g,i,ref d);i++){int n;SetupDiGetDeviceInterfaceDetail(s,ref d,IntPtr.Zero,0,out n,IntPtr.Zero);var b=Marshal.AllocHGlobal(n);Marshal.WriteInt32(b,IntPtr.Size==8?8:6);if(SetupDiGetDeviceInterfaceDetail(s,ref d,b,n,out n,IntPtr.Zero))l.Add(Marshal.PtrToStringUni(new IntPtr(b.ToInt64()+4)));Marshal.FreeHGlobal(b);}
  SetupDiDestroyDeviceInfoList(s);return l;}
 public AuraUsb(){foreach(var p in Paths()){if(p.IndexOf("vid_0b05&pid_19af",StringComparison.OrdinalIgnoreCase)<0)continue;
   var h=CreateFile(p,0xC0000000,3,IntPtr.Zero,3,0x40000000,IntPtr.Zero);if(h.IsInvalid){Info+="open error "+Marshal.GetLastWin32Error()+"; ";continue;}
   IntPtr q;CAPS c;HidD_GetPreparsedData(h,out q);HidP_GetCaps(q,out c);HidD_FreePreparsedData(q);Info+="usage "+c.UsagePage.ToString("x")+":"+c.Usage.ToString("x")+" in "+c.In+" out "+c.Out+"; ";
   if(c.Out<65){h.Dispose();continue;}inLen=c.In;outLen=c.Out;io=new FileStream(h,FileAccess.ReadWrite,1,true);
   var f=Ask(0x82,0x02);if(f!=null)Firmware=System.Text.Encoding.ASCII.GetString(f,2,16).Trim('\0',' ');
   var t=Ask(0xB0,0x30);if(t!=null){Table=new byte[60];Array.Copy(t,4,Table,0,60);}return;}
  if(io==null)throw new Exception("AURA LED Controller: "+Info);}
 void Send(params byte[] d){var b=new byte[outLen];b[0]=0xEC;Array.Copy(d,0,b,1,d.Length);io.Write(b,0,b.Length);}
 byte[] Ask(byte cmd,byte reply){Send(cmd);var end=DateTime.UtcNow.AddMilliseconds(1000);
  while(DateTime.UtcNow<end){var b=new byte[inLen];var cts=new CancellationTokenSource();var r=io.ReadAsync(b,0,inLen,cts.Token);if(!r.Wait(1000)){cts.Cancel();return null;}if(b[0]==0xEC&&b[1]==reply)return b;}return null;}
 public int Strips{get{return Table[2];}} public int BoardLeds{get{return Table[0x1B];}} public int Headers12V{get{return Table[0x1D];}}
 // channel: 0..n-1 - адресные разъёмы, -1 - сама плата. Настройку в память контроллера не записываем.
 public void Direct(int ch){Send(0x35,(byte)(ch<0?0:ch+1),0,0,0xFF);}
 public void Colors(int ch,uint[] bgr){for(int s=0;s<bgr.Length;s+=20){int n=Math.Min(20,bgr.Length-s);var d=new byte[4+n*3];d[0]=0x40;d[1]=(byte)((ch<0?4:ch)|(s+n>=bgr.Length?0x80:0));d[2]=(byte)s;d[3]=(byte)n;
   for(int i=0;i<n;i++){d[4+i*3]=(byte)bgr[s+i];d[5+i*3]=(byte)(bgr[s+i]>>8);d[6+i*3]=(byte)(bgr[s+i]>>16);}Send(d);}}
 public void Dispose(){if(io!=null)io.Dispose();}
}
