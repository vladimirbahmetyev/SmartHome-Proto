// Помощник для подсветки ASUS. Живёт в отдельном процессе: модули ASUS иногда падают
// и не должны ронять программу. Запуск: asus-light.exe control | usb | hid | sdk | ram | awake
//   control - забирает подсветку у Armoury Crate, пока запущен: иначе её эффект мигал бы вперемешку с нашими цветами
//   usb - материнская плата и её разъёмы, напрямую через USB-контроллер AURA
//   hid - беспроводные клавиатура и мышь, напрямую через их приёмники: без долгого поиска в SDK; кольцо на помпе Cooler Master
//   sdk - видеокарта через её модуль ASUS; так же мышь и клавиатура, если они не из hid
//   ram - оперативная память: передаёт цвета помощнику с правами администратора (ram-worker), см. класс Memory
//   ram-install | ram-remove - поставить или убрать этого помощника; код выхода 0 - готово, 2 - разрешения не дали
//   awake [id=N,id=N] - не даёт беспроводным мыши и клавиатуре уснуть. N - прежний таймер сна, если он уже известен.
//     Вывод: "@sleep <id> <N>" - таймер, который вернём; "@awake <id>" - сон отключён; "@restored <id>".
// Ввод, по строке: "<id> <RRGGBB> [<RRGGBB> ...]"; несколько цветов - зоны слева направо; "@XX" в конце - яркость, если устройство умеет её отдельно. Конец ввода - вернуть управление и выйти.
// Вывод: "@device <id> <число светодиодов>", "@ready", "@error <текст>", "@setup <id>" - устройству нужен ram-install,
// "@missing <id>" - служба ASUS устройство знает, а SDK не показал; тогда выходим, если не указан ключ any. Прочие строки пишут модули ASUS.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

abstract class Light {
    public string Id;
    public int Count;
    public abstract void Show(uint[] zones);
    public int Level = 255;             // яркость, если устройство умеет её отдельно от цвета
    public virtual void Close() { }     // вернуть то, что светило до нас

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

// Клавиатура или мышь через беспроводной приёмник или кабель. Спящее или отключённое устройство просто пропускает цвета.
abstract class HidLight : Light {
    const int Recheck = 3000;   // мс: могли подключить или вынуть кабель
    readonly string[] paths;
    Hid hid;
    int openedAt;

    protected HidLight(string id, string[] paths, int count) {
        Id = id;
        this.paths = paths;
        Count = count;
    }

    protected abstract IEnumerable<byte[]> Packets(uint[] zones);

    public override void Show(uint[] zones) {
        try {
            if (hid != null && unchecked(Environment.TickCount - openedAt) > Recheck) {
                openedAt = Environment.TickCount;
                if (Hid.Find(paths) != hid.Path) { hid.Dispose(); hid = null; }
            }
            if (hid == null) { hid = Hid.Open(paths); openedAt = Environment.TickCount; }
            if (hid == null) return;
            foreach (var packet in Packets(zones)) if (!hid.Send(packet)) throw new IOException();
        } catch (Exception) {   // приёмник вынули: откроем заново при следующем цвете
            if (hid != null) hid.Dispose();
            hid = null;
        }
    }
}

// ROG Strix Scope II 96 Wireless. Номер светодиода: столбец * 8 + ряд.
class KeyboardLight : HidLight {
    public static readonly string[] Paths = {"vid_0b05&pid_1ace&mi_02&col02"};
    const int Columns = 19, PerPacket = 14;
    static readonly byte[] leds = {
        0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 96, 104, 112, 120, 128, 136,
        1, 9, 17, 25, 33, 41, 49, 57, 65, 73, 81, 89, 97, 105, 121, 129, 137, 145,
        2, 10, 18, 26, 34, 42, 50, 58, 66, 74, 82, 90, 98, 106, 122, 130, 138, 146,
        3, 11, 19, 27, 35, 43, 51, 59, 67, 75, 83, 91, 99, 107, 123, 131, 139,
        4, 12, 20, 28, 36, 44, 52, 60, 68, 76, 84, 92, 100, 116, 124, 132, 140, 148,
        5, 13, 21, 45, 53, 61, 85, 93, 101, 109, 117, 125, 133, 141,
    };

    public KeyboardLight() : base("asus-keyboard", Paths, leds.Length) { }

    protected override IEnumerable<byte[]> Packets(uint[] zones) {
        for (int start = 0; start < leds.Length; start += PerPacket) {
            int count = Math.Min(PerPacket, leds.Length - start);
            var packet = new byte[5 + count * 4];
            packet[0] = 2; packet[1] = 0xC0; packet[2] = 0x81; packet[3] = (byte)count;
            for (int i = 0; i < count; i++) {
                uint color = Blend(zones, (leds[start + i] / 8 + 0.5) / Columns);
                packet[5 + i * 4] = leds[start + i];
                packet[6 + i * 4] = (byte)color;
                packet[7 + i * 4] = (byte)(color >> 8);
                packet[8 + i * 4] = (byte)(color >> 16);
            }
            yield return packet;
        }
    }
}

// ROG Chakram X: 7 светодиодов подсветки снизу, логотип и колесо.
class MouseLight : HidLight {
    public static readonly string[] Paths = {"vid_0b05&pid_1a18&mi_00", "vid_0b05&pid_1a1a&mi_00"};   // кабель важнее приёмника
    const int Leds = 9, PerPacket = 5;

    public MouseLight() : base("asus-mouse", Paths, Leds) { }

    protected override IEnumerable<byte[]> Packets(uint[] zones) {
        for (int start = 0; start < Leds; start += PerPacket) {
            int count = Math.Min(PerPacket, Leds - start);
            var packet = new byte[6 + count * 3];
            packet[1] = 0x51; packet[2] = 0x29; packet[3] = (byte)count; packet[5] = (byte)start;
            for (int i = 0; i < count; i++) {
                uint color = Blend(zones, (start + i + 0.5) / Leds);
                packet[6 + i * 3] = (byte)color;
                packet[7 + i * 3] = (byte)(color >> 8);
                packet[8 + i * 3] = (byte)(color >> 16);
            }
            yield return packet;
        }
    }
}

// Кольцо вокруг экрана помпы Cooler Master MasterLiquid 360 Ion. Через тот же канал управляют насосом,
// поэтому трогаем только отчёт подсветки кольца и меняем в прочитанном лишь эффект, яркость и цвет. В память помпы не сохраняем.
// На каждую команду помпа вспыхивает, даже из родной программы: лишние цвета отсеивает программа, без нужды не пишем.
// Свой поток - чтобы помпа не задерживала клавиатуру и мышь.
class PumpRing : Light {
    public static readonly string[] Paths = {"vid_2516&pid_0208&mi_00"};
    const byte Report = 9, Static = 3;
    const int Effect = 1, Brightness = 5, Color = 8, Length = 29;   // места в отчёте
    const int Recheck = 10000;   // мс: цвет могла сменить MasterCTRL
    readonly AutoResetEvent changed = new AutoResetEvent(false);
    readonly object gate = new object();
    readonly Thread worker;
    uint? color;   // яркость и цвет; null - светит настройка из MasterCTRL
    volatile bool closing;
    Hid hid;
    byte[] before;

    public PumpRing() {
        Id = "asus-ring";
        Count = 1;
        worker = new Thread(Work) {IsBackground = true};
        worker.Start();
    }

    public override void Show(uint[] zones) { Want(Blend(zones, 0.5) | (uint)Level << 24); }

    void Want(uint? next) {
        lock (gate) {
            if (next == color) return;
            color = next;
        }
        changed.Set();
    }

    void Work() {
        while (!closing) Step(changed.WaitOne(Recheck));
        Step(true);
        Drop();
    }

    void Step(bool fresh) {
        uint? want;
        lock (gate) want = color;
        if (want == null && before == null) return;
        try {
            if (hid == null) hid = Hid.Open(Paths);
            if (hid == null) return;
            if (want != null) { Update(want.Value, fresh); return; }
            if (!Send(before)) throw new IOException();
            before = null;
        } catch (Exception) { Drop(); }   // помпа пропала: откроем заново
    }

    // Новый цвет шлём сразу, как MasterCTRL: одна команда, без чтения перед ней. Читаем только при редкой проверке.
    void Update(uint rgb, bool fresh) {
        byte[] now = null;
        if (before == null || !fresh) {
            now = hid.GetFeature(Report);
            if (now == null || now[0] != Report) throw new IOException();
            if (before == null) before = now;
        }
        var report = (byte[])before.Clone();
        report[Effect] = Static;
        report[Brightness] = (byte)(rgb >> 24);
        report[Color] = (byte)rgb;
        report[Color + 1] = (byte)(rgb >> 8);
        report[Color + 2] = (byte)(rgb >> 16);
        if (now != null && Same(now, report)) return;
        if (!Send(report)) throw new IOException();
    }

    static bool Same(byte[] a, byte[] b) {
        for (int i = 0; i < Length; i++) if (a[i] != b[i]) return false;
        return true;
    }

    // Ровно 29 байт, как MasterCTRL.
    bool Send(byte[] report) { return hid.SetFeature(report, Length); }

    void Drop() {
        if (hid != null) hid.Dispose();
        hid = null;
    }

    public override void Close() {
        Want(null);
        closing = true;
        changed.Set();
        worker.Join(1000);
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

[ComImport, Guid("9fcf439b-f9ed-4f93-b775-13305be23e55"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
interface IAuraDevelopement {   // порядок методов - как в библиотеке ASUS
    [return: MarshalAs(UnmanagedType.IDispatch)] object GetAllDevices();
    [return: MarshalAs(UnmanagedType.IDispatch)] object EumerateHalInfo();
    [return: MarshalAs(UnmanagedType.IDispatch)] object EumerateDevicesFromHal([In] ref Guid modules, uint count);
    void AURARequireToken(uint token);
}

// Устройство через его собственный модуль ASUS: секунды. Общий поиск SDK идёт минутами, падает в модулях мыши и клавиатуры,
// а модуль памяти без прав администратора зависает в нём и занимает шину памяти для всех программ. Поэтому им не пользуемся.
static class AuraSdk {
    const int Manual = 0;
    static IAuraDevelopement sdk;
    static readonly Dictionary<string, string> modules = new Dictionary<string, string> {
        {"asus-vga", "AacVga.Hal.1"}, {"asus-keyboard", "ClaymoreKeyboard.Hal.1"}, {"asus-mouse", "RogMouse.Hal.1"}, {"asus-ram", "AacKingstonDram.Hal.1"},
    };

    public static bool Has(string id) { return Type.GetTypeFromProgID(modules[id]) != null; }

    // null - устройства нет или модуль не ответил.
    public static Light Find(string id) {
        try {
            var module = Type.GetTypeFromProgID(modules[id]);
            var type = Type.GetTypeFromProgID("asus.aura.1");
            if (module == null || type == null) return null;
            if (sdk == null) {
                sdk = (IAuraDevelopement)Activator.CreateInstance(type);
                sdk.AURARequireToken(0);   // просим управление: без этого SDK молча выбрасывает цвета
            }
            var guid = module.GUID;
            var all = sdk.EumerateDevicesFromHal(ref guid, 1);
            if (Convert.ToInt32(Com.Get(all, "Count")) == 0) return null;
            var device = Com.Get(all, "Item", 0);
            Com.Call(device, "SetMode", Manual);
            return new SdkLight(id, device);
        } catch (Exception) {
            return null;
        }
    }
}

// Оперативная память Kingston Fury. Её подсветка висит на шине памяти, куда ASUS пускает только с правами администратора.
// Поэтому красит её отдельный помощник: он лежит в Program Files, где его не подменить, и запускается задачей Windows.
// Обычный помощник (режим ram) передаёт ему цвета через именованный канал; ничего, кроме цветов, тот не принимает.
static class Memory {
    const string Id = "asus-ram", Task = "SmartHome Ambilight Memory", Version = "1";
    const int Wait = 30000;
    static readonly string folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), Task);
    static readonly string exe = Path.Combine(folder, "asus-light.exe"), version = Path.Combine(folder, "version.txt");

    static string User { get { using (var me = WindowsIdentity.GetCurrent()) return me.User.Value; } }
    static string Pipe { get { return "SmartHomeAmbilight-ram-" + User; } }

    static bool Installed { get { return File.Exists(exe) && File.Exists(version) && File.ReadAllText(version) == Version; } }

    static int Tasks(string arguments) {
        var file = Path.Combine(Environment.SystemDirectory, "schtasks.exe");
        using (var process = Process.Start(new ProcessStartInfo(file, arguments) {UseShellExecute = false, CreateNoWindow = true})) {
            process.WaitForExit();
            return process.ExitCode;
        }
    }

    // Обычный помощник: передаёт строки в обе стороны.
    public static void Bridge(TextReader input, TextWriter output, Action<string> say) {
        bool present = AuraSdk.Has(Id);
        if (!present || !Installed || Tasks("/run /tn \"" + Task + "\"") != 0) {
            if (present) say("setup " + Id);
            say("ready");
            while (input.ReadLine() != null) { }
            return;
        }
        using (var pipe = new NamedPipeClientStream(".", Pipe, PipeDirection.InOut, PipeOptions.Asynchronous)) {
            try { pipe.Connect(Wait); } catch (TimeoutException) { throw new Exception("помощник для памяти не запустился"); }
            var back = new Thread(() => {
                try {
                    var reader = new StreamReader(pipe, new UTF8Encoding(false));
                    string line;
                    while ((line = reader.ReadLine()) != null) lock (output) { output.Write(line + "\n"); output.Flush(); }
                } catch (Exception) { }
                Process.GetCurrentProcess().Kill();   // помощник ушёл: программа запустит нас заново
            }) {IsBackground = true};
            back.Start();
            var writer = new StreamWriter(pipe, new UTF8Encoding(false)) {AutoFlush = true, NewLine = "\n"};
            string text;
            while ((text = input.ReadLine()) != null) writer.WriteLine(text);
        }
    }

    // Помощник с правами администратора: ждёт одного подключения от того же пользователя.
    public static void Serve(Action<TextReader, TextWriter> work) {
        var rights = new PipeSecurity();
        rights.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(User), PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance, AccessControlType.Allow));
        using (var pipe = new NamedPipeServerStream(Pipe, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 4096, 4096, rights)) {
            var connected = pipe.BeginWaitForConnection(null, null);
            if (!connected.AsyncWaitHandle.WaitOne(Wait)) return;
            pipe.EndWaitForConnection(connected);
            work(new StreamReader(pipe, new UTF8Encoding(false)), new StreamWriter(pipe, new UTF8Encoding(false)));
        }
    }

    public static Light Find() {
        for (int attempt = 0; attempt < 3; attempt++) {
            var light = AuraSdk.Find(Id);
            if (light != null) return light;
            Thread.Sleep(1000);
        }
        throw new Exception("память не ответила, ищу заново");
    }

    // Спрашивает разрешение Windows и повторяет ту же команду с правами администратора.
    public static int Elevate(string command) {
        var self = Assembly.GetExecutingAssembly().Location;
        try {
            using (var process = Process.Start(new ProcessStartInfo(self, command + " " + User) {Verb = "runas", UseShellExecute = true})) {
                process.WaitForExit();
                return process.ExitCode;
            }
        } catch (System.ComponentModel.Win32Exception) {
            return 2;   // нажали "Нет"
        }
    }

    // Возвращает код выхода: 0 - готово, 1 - ошибка, 3 - разрешение дал другой пользователь, под ним память не покрасить.
    public static int Install(string user) {
        if (user != User) return 3;
        Remove();
        Directory.CreateDirectory(folder);
        File.Copy(Assembly.GetExecutingAssembly().Location, exe, true);
        var plan = Path.Combine(folder, "task.xml");
        File.WriteAllText(plan, @"<?xml version=""1.0"" encoding=""UTF-16""?>
<Task version=""1.2"" xmlns=""http://schemas.microsoft.com/windows/2004/02/mit/task"">
  <RegistrationInfo><Description>Подсветка оперативной памяти для SmartHome Ambilight</Description></RegistrationInfo>
  <Principals><Principal id=""Author""><UserId>" + User + @"</UserId><LogonType>InteractiveToken</LogonType><RunLevel>HighestAvailable</RunLevel></Principal></Principals>
  <Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Priority>5</Priority></Settings>
  <Actions Context=""Author""><Exec><Command>""" + exe + @"""</Command><Arguments>ram-worker</Arguments></Exec></Actions>
</Task>", Encoding.Unicode);
        if (Tasks("/create /f /tn \"" + Task + "\" /xml \"" + plan + "\"") != 0) return 1;
        File.Delete(plan);
        File.WriteAllText(version, Version);
        return 0;
    }

    public static int Remove() {
        Tasks("/delete /f /tn \"" + Task + "\"");
        foreach (var process in Process.GetProcessesByName("asus-light")) using (process) {
            try {
                if (!string.Equals(process.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) continue;
                process.Kill();
                process.WaitForExit(5000);
            } catch (Exception) { }   // чужой процесс или уже вышел
        }
        foreach (var file in new[] {exe, version, Path.Combine(folder, "task.xml")}) if (File.Exists(file)) File.Delete(file);
        if (Directory.Exists(folder) && Directory.GetFileSystemEntries(folder).Length == 0) Directory.Delete(folder);
        return 0;
    }
}

// Таймер сна беспроводного устройства. Меняем только в его оперативной памяти, командой сохранения не пользуемся.
class SleepTimer {
    public const int Never = 0xFF;
    public readonly string Id;
    readonly string[] paths;
    readonly byte query, report;
    readonly int battery, timer, alert;
    readonly Func<byte, byte, byte[]> command;

    // query - вторая половина запроса 0x12; battery, timer, alert - места в ответе.
    public SleepTimer(string id, string[] paths, byte report, byte query, int battery, int timer, int alert, Func<byte, byte, byte[]> command) {
        Id = id;
        this.paths = paths;
        this.report = report;
        this.query = query;
        this.battery = battery;
        this.timer = timer;
        this.alert = alert;
        this.command = command;
    }

    // Делает таймер равным value(текущий). Возвращает прежний и новый; null - устройство спит, выключено или не подключено.
    public int[] Change(Func<int, int> value) {
        using (var hid = Hid.Open(paths)) {
            if (hid == null) return null;
            var before = Read(hid);
            if (before == null) return null;
            int target = value(before[timer]);
            if (target == before[timer]) return new[] {target, target};
            hid.Ask(Packet(command((byte)target, before[alert])), 2);
            var after = Read(hid);
            return after == null ? null : new[] {before[timer], (int)after[timer]};
        }
    }

    byte[] Read(Hid hid) {
        var reply = hid.Ask(Packet(new byte[] {0x12, query}), 2);
        // Спящее устройство отвечает отказом или нулями.
        if (reply == null || reply[battery] == 0 || reply[battery] > 100) return null;
        return reply[timer] <= 4 || reply[timer] == Never ? reply : null;
    }

    byte[] Packet(byte[] data) {
        var packet = new byte[data.Length + 1];
        packet[0] = report;
        data.CopyTo(packet, 1);
        return packet;
    }
}

// HID-канал с ответами: первый байт пакета - номер отчёта.
class Hid : IDisposable {
    public readonly string Path;
    readonly FileStream io;
    readonly int inLength, outLength;

    Hid(string path, FileStream io, int inLength, int outLength) {
        Path = path;
        this.io = io;
        this.inLength = inLength;
        this.outLength = outLength;
    }

    // Первое подключённое устройство из списка; null - ни одного.
    public static string Find(string[] parts) {
        var all = AuraUsb.Paths();
        foreach (var part in parts) {
            var found = all.Find(path => path.IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0);
            if (found != null) return found;
        }
        return null;
    }

    public static Hid Open(string[] parts) {
        var path = Find(parts);
        if (path == null) return null;
        int input, output;
        var stream = AuraUsb.Open(path, out input, out output);
        return stream == null ? null : new Hid(path, stream, input, output);
    }

    public bool Send(byte[] packet) {
        var request = new byte[outLength];
        packet.CopyTo(request, 0);
        return io.WriteAsync(request, 0, outLength).Wait(500);
    }

    // Ответ начинается с тех же байтов, что и запрос; чужие пакеты пропускаем.
    public byte[] Ask(byte[] packet, int match) {
        if (!Send(packet)) return null;
        var end = DateTime.UtcNow.AddMilliseconds(500);
        while (DateTime.UtcNow < end) {
            var reply = new byte[inLength];
            if (!io.ReadAsync(reply, 0, inLength).Wait(500)) return null;
            if (reply[1] == 0xFF && reply[2] == 0xAA) return null;
            bool same = true;
            for (int i = 0; i <= match; i++) same &= reply[i] == packet[i];
            if (same) return reply;
        }
        return null;
    }

    const int FeatureLength = 55;   // у помпы Cooler Master, другим устройствам эти отчёты не шлём
    [DllImport("hid.dll")] static extern bool HidD_GetFeature(SafeFileHandle device, byte[] report, int length);
    [DllImport("hid.dll")] static extern bool HidD_SetFeature(SafeFileHandle device, byte[] report, int length);

    public byte[] GetFeature(byte id) {
        var report = new byte[FeatureLength];
        report[0] = id;
        return HidD_GetFeature(io.SafeFileHandle, report, report.Length) ? report : null;
    }

    public bool SetFeature(byte[] report, int length) { return HidD_SetFeature(io.SafeFileHandle, report, length); }

    public void Dispose() { io.Dispose(); }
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

// Сколько всего записей сделала служба подсветки ASUS. 0 - узнать нельзя.
// Счётчики чужой службы без прав администратора отдаёт только общий список процессов.
static class ServiceActivity {
    const int ProcessList = 5, TooSmall = unchecked((int)0xC0000004);
    const int NameLength = 56, NameText = 64, WriteCount = 216;   // места полей в записи о процессе, x64
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int size, out int needed);

    static int size = 1 << 20;

    public static ulong Writes() {
        for (int attempt = 0; attempt < 5; attempt++) {
            var buffer = Marshal.AllocHGlobal(size);
            try {
                int needed, status = NtQuerySystemInformation(ProcessList, buffer, size, out needed);
                if (status == TooSmall) { size = needed + (1 << 16); continue; }
                return status == 0 ? Sum(buffer) : 0;
            } finally {
                Marshal.FreeHGlobal(buffer);
            }
        }
        return 0;
    }

    static ulong Sum(IntPtr entry) {
        ulong total = 0;
        for (;;) {
            int length = Marshal.ReadInt16(entry, NameLength) / 2;
            var text = Marshal.ReadIntPtr(entry, NameText);
            if (length > 0 && text != IntPtr.Zero && Marshal.PtrToStringUni(text, length) == "LightingService.exe") total += (ulong)Marshal.ReadInt64(entry, WriteCount);
            int next = Marshal.ReadInt32(entry);
            if (next == 0) return total;
            entry = IntPtr.Add(entry, next);
        }
    }
}

static class Program {
    const int Refresh = 2000;       // мс: повторяем цвет, если Armoury Crate его перебила
    const int RamRefresh = 5000;
    const int RamPause = 300;       // мс: запись в память занимает 80 мс, а шину ждут и другие программы
    static readonly object gate = new object();
    static readonly Dictionary<string, string> wanted = new Dictionary<string, string>();
    static readonly AutoResetEvent wake = new AutoResetEvent(false);
    static volatile bool closing;
    static TextWriter output;
    static TextReader input;

    static void Say(string text) {
        lock (output) { output.Write("\n@" + text + "\n"); output.Flush(); }   // модули ASUS могли не закончить строку
    }

    static string NextLine() {
        try { return input.ReadLine(); } catch (IOException) { return null; }   // канал оборвали
    }

    // Храним только последний цвет: медленная клавиатура пропускает лишние кадры, а не копит их.
    static void Read() {
        string line;
        while ((line = NextLine()) != null) {
            if (!Regex.IsMatch(line, "^[a-z0-9-]+( [0-9a-f]{6}){1,32}( @[0-9a-f]{2})?$")) continue;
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

    static List<Light> FindHid() {
        var lights = new List<Light>();
        if (Hid.Find(KeyboardLight.Paths) != null) lights.Add(new KeyboardLight());
        if (Hid.Find(MouseLight.Paths) != null) lights.Add(new MouseLight());
        if (Hid.Find(PumpRing.Paths) != null) lights.Add(new PumpRing());
        return lights;
    }

    static List<Light> FindSdk(bool any) {
        var direct = FindHid().ConvertAll(l => l.Id);   // их ведёт режим hid
        var expected = Expected().FindAll(id => !direct.Contains(id));
        var search = new List<string>(expected);
        if (!search.Contains("asus-vga")) search.Add("asus-vga");
        var lights = new List<Light>();
        for (int attempt = 1; ; attempt++) {
            foreach (var id in search) {
                if (closing || lights.Exists(l => l.Id == id)) continue;
                var light = AuraSdk.Find(id);
                if (light != null) lights.Add(light);
            }
            var missing = expected.FindAll(id => !lights.Exists(l => l.Id == id));
            if (missing.Count == 0 || closing) return lights;
            if (attempt < 5) { Thread.Sleep(2000); continue; }
            foreach (var id in missing) Say("missing " + id);
            if (any) return lights;
            throw new Exception("SDK показал не все устройства, ищу заново");
        }
    }

    const int AwakeCheck = 15000;   // мс: чаще самого короткого таймера сна
    static readonly SleepTimer[] sleepers = {
        new SleepTimer("asus-keyboard", KeyboardLight.Paths, 2, 0x01, 6, 7, 10, (value, alert) => new byte[] {0x51, 0x38, 0, 0, value}),
        new SleepTimer("asus-mouse", MouseLight.Paths, 0, 0x07, 5, 6, 7, (value, alert) => new byte[] {0x51, 0x37, 0, 0, value, 0, alert}),
    };

    static int[] Change(SleepTimer device, Func<int, int> value) {
        try {
            return device.Change(value);
        } catch (Exception) {
            return null;   // приёмник вынули посреди обмена
        }
    }

    // Компьютер засыпает или выключается: возвращаем таймер, чтобы устройства не светили от батареи впустую.
    static void OnPower(bool leaving) {
        lock (sleepers) {
            paused = leaving;
            if (leaving) Restore();
        }
        wake.Set();
    }

    static readonly Dictionary<string, int> before = new Dictionary<string, int>();
    static bool paused;

    static void KeepAwake(string saved) {
        foreach (Match m in Regex.Matches(saved, "([a-z-]+)=([0-4])(?![0-9])")) before[m.Groups[1].Value] = int.Parse(m.Groups[2].Value);
        var awake = new HashSet<string>();
        // Подписка из отдельного MTA-потока: тогда .NET сам заводит окно для системных событий.
        var events = new Thread(() => {
            SystemEvents.SessionEnding += (s, e) => OnPower(true);
            SystemEvents.PowerModeChanged += (s, e) => { if (e.Mode != PowerModes.StatusChange) OnPower(e.Mode == PowerModes.Suspend); };
        }) {IsBackground = true};
        events.SetApartmentState(ApartmentState.MTA);
        events.Start();
        Say("ready");
        while (!closing) {
            lock (sleepers) foreach (var device in sleepers) {
                if (closing || paused) break;
                // Прежний таймер сообщаем до замены: если нас прервут, программа сможет его вернуть.
                var result = Change(device, now => {
                    if (now != SleepTimer.Never) { before[device.Id] = now; Say("sleep " + device.Id + " " + now); }
                    return SleepTimer.Never;
                });
                if (result != null && result[1] == SleepTimer.Never && awake.Add(device.Id)) Say("awake " + device.Id);
            }
            wake.WaitOne(AwakeCheck);
        }
        lock (sleepers) Restore();
    }

    static void Restore() {
        foreach (var device in sleepers) {
            int old;
            if (!before.TryGetValue(device.Id, out old)) continue;
            for (int attempt = 0; attempt < 3; attempt++) {
                var result = Change(device, now => old);
                if (result != null && result[1] == old) { Say("restored " + device.Id); break; }
                Thread.Sleep(100);
            }
        }
    }

    const int BusyWrites = 5;    // записей в секунду: столько служба ASUS делает, только когда крутит свой эффект
    const int BusySeconds = 3;   // короткий всплеск бывает и в ответ на наш запрос

    // Не ждёт поиска устройств, поэтому служба ASUS замолкает сразу.
    static void HoldControl() {
        var type = Type.GetTypeFromProgID("aura.sdk.1");
        var sdk = type == null ? null : Activator.CreateInstance(type);
        if (sdk != null) Com.Call(sdk, "SwitchMode");
        Say("ready");
        ulong last = 0;
        int busy = 0;
        while (!closing) {
            wake.WaitOne(1000);
            if (sdk == null || closing) continue;
            // Управление могла вернуть себе Armoury Crate или прошлый помощник. Без повода не просим: каждый запрос - лишнее мигание.
            ulong now = ServiceActivity.Writes();
            busy = now > last + BusyWrites && last > 0 ? busy + 1 : 0;
            last = now;
            if (busy < BusySeconds) continue;
            Com.Call(sdk, "SwitchMode");
            busy = 0;
        }
        if (sdk != null) Com.Call(sdk, "ReleaseControl", 0u);   // бывает до двух минут
    }

    static void Run(string mode, bool any) {
        bool ram = mode == "ram-worker";
        var lights = ram ? new List<Light> {Memory.Find()} : mode == "usb" ? FindUsb() : mode == "hid" ? FindHid() : FindSdk(any);
        foreach (var light in lights) Say("device " + light.Id + " " + light.Count);
        Say("ready");

        var shown = new Dictionary<string, string>();
        while (!closing) {
            bool signalled = wake.WaitOne(ram ? RamRefresh : Refresh);
            foreach (var light in lights) {
                if (closing) break;
                string color, old;
                lock (gate) if (!wanted.TryGetValue(light.Id, out color)) continue;
                if (signalled && shown.TryGetValue(light.Id, out old) && old == color) continue;
                int at = color.IndexOf(" @");
                light.Level = at < 0 ? 255 : Convert.ToInt32(color.Substring(at + 2), 16);
                light.Show(Parse(at < 0 ? color : color.Substring(0, at)));
                shown[light.Id] = color;
            }
            if (ram && !closing) Thread.Sleep(RamPause);
        }
        foreach (var light in lights) light.Close();
    }

    [STAThread]
    static void Main(string[] args) {
        if (args.Length > 0 && (args[0] == "ram-install" || args[0] == "ram-remove")) Environment.Exit(Setup(args));
        Start(args);
        try { output.Flush(); } catch (Exception) { }   // канал уже закрыт
        Process.GetCurrentProcess().Kill();   // обычный выход может зависнуть в чужих модулях и в открытом HID
    }

    // Без второго слова - просьба от программы: спрашиваем разрешение и ждём.
    static int Setup(string[] args) {
        try {
            if (args.Length < 2) return Memory.Elevate(args[0]);
            return args[0] == "ram-install" ? Memory.Install(args[1]) : Memory.Remove();
        } catch (Exception) {
            return 1;
        }
    }

    static void Start(string[] args) {
        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        input = Console.In;
        var mode = args.Length > 0 ? args[0] : "";
        if (Array.IndexOf(new[] {"control", "usb", "hid", "sdk", "awake", "ram", "ram-worker"}, mode) < 0) return;
        if (!mode.StartsWith("ram")) new Thread(Read) {IsBackground = true}.Start();
        // Прошлый помощник может ещё минуту возвращать управление: перехватываем, не дожидаясь.
        if (mode == "control") {
            try {
                HoldControl();
            } catch (Exception e) {
                Say("error " + e.Message.Replace('\n', ' ').Replace('\r', ' '));
            }
            return;
        }
        // Прошлый помощник мог ещё не вернуть управление: ждём его.
        using (var single = new Mutex(false, "SmartHomeAmbilight-" + mode)) {
            try {
                while (!single.WaitOne(200)) if (closing) return;
            } catch (AbandonedMutexException) { }
            try {
                if (mode == "ram") Memory.Bridge(input, output, Say);
                else if (mode == "ram-worker") Memory.Serve((from, to) => {
                    input = from;
                    output = to;
                    new Thread(Read) {IsBackground = true}.Start();
                    try {
                        Run(mode, false);
                    } catch (IOException) {   // программа закрылась
                    } catch (Exception e) {
                        Say("error " + e.Message.Replace('\n', ' ').Replace('\r', ' '));
                        Thread.Sleep(500);   // дать прочитать
                    }
                });
                else if (mode == "awake") KeepAwake(args.Length > 1 ? args[1] : "");
                else Run(mode, args.Length > 1 && args[1] == "any");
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
 internal static FileStream Open(string path,out int input,out int output){input=output=0;var h=CreateFile(path,0xC0000000,3,IntPtr.Zero,3,0x40000000,IntPtr.Zero);if(h.IsInvalid)return null;
  IntPtr q;CAPS c;HidD_GetPreparsedData(h,out q);HidP_GetCaps(q,out c);HidD_FreePreparsedData(q);input=c.In;output=c.Out;if(c.In<16||c.Out<16){h.Dispose();return null;}return new FileStream(h,FileAccess.ReadWrite,1,true);}
 internal static List<string> Paths(){var l=new List<string>();Guid g;HidD_GetHidGuid(out g);var s=SetupDiGetClassDevs(ref g,null,IntPtr.Zero,0x12);var d=new DID();d.cb=Marshal.SizeOf(typeof(DID));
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
