// Захват основного монитора через Windows Graphics Capture.
//
// Почему не Desktop Duplication: пока он включён, игры с генерацией кадров теряют до 44% FPS.
// Здесь потеря около 2%, потому что система сама отдаёт кадры не чаще kUpdateInterval.
//
// Кадр остаётся в видеопамяти: видеокарта строит уменьшенные копии (mip-уровни),
// а в обычную память копируется только маленькая картинка шириной до 256 пикселей.
#include <napi.h>
#include <d3d11_4.h>
#include <dxgi1_2.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <wrl/client.h>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
namespace wgc = winrt::Windows::Graphics::Capture;
namespace wdx = winrt::Windows::Graphics::DirectX;

namespace {

constexpr UINT kMaxWidth = 256;
constexpr auto kUpdateInterval = std::chrono::milliseconds(100);

struct Image {
    std::vector<uint8_t> rgba;
    UINT width = 0;
    UINT height = 0;
};

void Check(HRESULT hr, const char* what) {
    if (SUCCEEDED(hr)) return;
    char text[128];
    std::snprintf(text, sizeof(text), "%s (0x%08lX)", what, static_cast<unsigned long>(hr));
    throw std::runtime_error(text);
}

class Capturer {
public:
    // false - картинка на экране не изменилась за timeout.
    bool Grab(UINT timeout, Image& out) {
        std::lock_guard<std::mutex> lock(mutex_);
        try {
            const HMONITOR monitor = MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY);
            if (session_ && (monitor != monitor_ || closed_)) Reset(false);   // монитор сменили или отключили
            if (!session_) Open(monitor);
            if (GrabFrame(timeout, out)) return true;
            Check(device_->GetDeviceRemovedReason(), "Graphics device lost");
            return false;
        } catch (const winrt::hresult_error& error) {
            Reset(device_ && FAILED(device_->GetDeviceRemovedReason()));
            Check(error.code(), "Windows Graphics Capture");
            throw std::runtime_error("Windows Graphics Capture");
        } catch (...) {
            // Следующий вызов подключится заново. Устройство пересоздаём, только если оно потеряно.
            Reset(device_ && FAILED(device_->GetDeviceRemovedReason()));
            throw;
        }
    }

    void Close() {
        std::lock_guard<std::mutex> lock(mutex_);
        Reset(false);
    }

private:
    void ReleaseFrame() {
        if (frame_) frame_.Close();
        frame_ = nullptr;
    }

    void Reset(bool dropDevice) {
        ReleaseFrame();
        if (session_) session_.Close();
        if (pool_) pool_.Close();
        session_ = nullptr;
        pool_ = nullptr;
        item_ = nullptr;
        staging_.Reset();
        view_.Reset();
        texture_.Reset();
        if (dropDevice) {
            context_.Reset();
            device_.Reset();
        }
    }

    void CreateDevice(IDXGIAdapter1* adapter, const LUID& luid) {
        if (device_ && luid.LowPart == luid_.LowPart && luid.HighPart == luid_.HighPart) return;
        context_.Reset();
        device_.Reset();
        Check(D3D11CreateDevice(adapter, D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                                D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0,
                                D3D11_SDK_VERSION, &device_, nullptr, &context_), "D3D11CreateDevice");
        luid_ = luid;
        // Уступаем видеокарту играм: нам не страшно подождать.
        ComPtr<ID3D11Multithread> threads;   // WGC работает с устройством из своего потока
        if (SUCCEEDED(device_.As(&threads))) threads->SetMultithreadProtected(TRUE);
        ComPtr<IDXGIDevice> dxgi;
        if (SUCCEEDED(device_.As(&dxgi))) dxgi->SetGPUThreadPriority(-7);
    }

    // Создаёт устройство на той видеокарте, к которой подключён монитор.
    void OpenDevice(HMONITOR monitor) {
        ComPtr<IDXGIFactory1> factory;
        Check(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");

        ComPtr<IDXGIAdapter1> adapter;
        for (UINT a = 0; factory->EnumAdapters1(a, &adapter) == S_OK; ++a) {
            ComPtr<IDXGIOutput> output;
            for (UINT o = 0; adapter->EnumOutputs(o, &output) == S_OK; ++o) {
                DXGI_OUTPUT_DESC desc;
                Check(output->GetDesc(&desc), "GetDesc");
                if (desc.Monitor == monitor) {
                    DXGI_ADAPTER_DESC1 adapterDesc;
                    Check(adapter->GetDesc1(&adapterDesc), "GetDesc1");
                    CreateDevice(adapter.Get(), adapterDesc.AdapterLuid);
                    return;
                }
            }
        }
        throw std::runtime_error("Primary monitor not found");
    }

    void Open(HMONITOR monitor) {
        try {
            winrt::init_apartment(winrt::apartment_type::multi_threaded);
        } catch (const winrt::hresult_error&) {
            // поток уже настроен
        }
        OpenDevice(monitor);
        auto interop = winrt::get_activation_factory<wgc::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        const winrt::guid id = winrt::guid_of<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem>();
        wgc::GraphicsCaptureItem item{nullptr};
        winrt::check_hresult(interop->CreateForMonitor(monitor, id, winrt::put_abi(item)));

        ComPtr<IDXGIDevice> dxgi;
        Check(device_.As(&dxgi), "IDXGIDevice");
        winrt::com_ptr<::IInspectable> inspectable;
        Check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.Get(), inspectable.put()), "CreateDirect3D11DeviceFromDXGIDevice");

        size_ = item.Size();
        // Один буфер: пока мы держим кадр, системе некуда копировать следующие.
        pool_ = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(
            inspectable.as<wdx::Direct3D11::IDirect3DDevice>(), wdx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size_);
        ResetEvent(arrived_.get());
        pool_.FrameArrived([event = arrived_.get()](auto&&, auto&&) { SetEvent(event); });
        session_ = pool_.CreateCaptureSession(item);
        session_.IsCursorCaptureEnabled(false);
        const auto has = [](const wchar_t* property) {
            return winrt::Windows::Foundation::Metadata::ApiInformation::IsPropertyPresent(
                L"Windows.Graphics.Capture.GraphicsCaptureSession", property);
        };
        if (has(L"IsBorderRequired")) session_.IsBorderRequired(false);      // без жёлтой рамки
        if (has(L"MinUpdateInterval")) session_.MinUpdateInterval(kUpdateInterval);
        item_ = item;
        monitor_ = monitor;
        closed_ = false;
        item_.Closed([this](auto&&, auto&&) { closed_ = true; });
        session_.StartCapture();
    }

    bool GrabFrame(UINT timeout, Image& out) {
        ReleaseFrame();
        frame_ = pool_.TryGetNextFrame();
        if (!frame_) {
            WaitForSingleObject(arrived_.get(), timeout);
            frame_ = pool_.TryGetNextFrame();
        }
        if (!frame_) return false;
        const auto size = frame_.ContentSize();
        if (size.Width != size_.Width || size.Height != size_.Height) {
            Reset(false);   // сменилось разрешение
            return false;
        }
        auto access = frame_.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
        ComPtr<ID3D11Texture2D> screen;
        Check(access->GetInterface(IID_PPV_ARGS(&screen)), "GetInterface");
        Read(screen.Get(), out);
        return true;
    }

    static void CopyPixels(const uint8_t* bgra, size_t pitch, Image& out) {
        out.rgba.resize(static_cast<size_t>(out.width) * out.height * 4);
        uint8_t* to = out.rgba.data();
        for (UINT y = 0; y < out.height; ++y) {
            const uint8_t* from = bgra + y * pitch;
            for (UINT x = 0; x < out.width; ++x, from += 4, to += 4) {
                to[0] = from[2];
                to[1] = from[1];
                to[2] = from[0];
                to[3] = 255;
            }
        }
    }

    void CreateTextures(const D3D11_TEXTURE2D_DESC& source) {
        if (source.Format != DXGI_FORMAT_B8G8R8A8_UNORM) {
            throw std::runtime_error("Unsupported screen format " + std::to_string(source.Format));
        }
        level_ = 0;
        while ((source.Width >> level_) > kMaxWidth) ++level_;

        D3D11_TEXTURE2D_DESC desc = {};
        desc.Width = source.Width;
        desc.Height = source.Height;
        desc.MipLevels = level_ + 1;
        desc.ArraySize = 1;
        desc.Format = source.Format;
        desc.SampleDesc.Count = 1;
        desc.BindFlags = D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE;
        desc.MiscFlags = D3D11_RESOURCE_MISC_GENERATE_MIPS;
        Check(device_->CreateTexture2D(&desc, nullptr, &texture_), "CreateTexture2D");
        Check(device_->CreateShaderResourceView(texture_.Get(), nullptr, &view_), "CreateShaderResourceView");

        width_ = source.Width >> level_;
        height_ = (source.Height >> level_) ? (source.Height >> level_) : 1;
        desc.Width = width_;
        desc.Height = height_;
        desc.MipLevels = 1;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.BindFlags = 0;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        desc.MiscFlags = 0;
        Check(device_->CreateTexture2D(&desc, nullptr, &staging_), "CreateTexture2D staging");
    }

    // Уменьшает кадр на видеокарте и копирует результат в память.
    void Read(ID3D11Texture2D* screen, Image& out) {
        if (!texture_) {
            D3D11_TEXTURE2D_DESC desc;
            screen->GetDesc(&desc);
            CreateTextures(desc);
        }
        context_->CopySubresourceRegion(texture_.Get(), 0, 0, 0, 0, screen, 0, nullptr);
        context_->GenerateMips(view_.Get());
        context_->CopySubresourceRegion(staging_.Get(), 0, 0, 0, 0, texture_.Get(), level_, nullptr);

        D3D11_MAPPED_SUBRESOURCE map;
        Check(context_->Map(staging_.Get(), 0, D3D11_MAP_READ, 0, &map), "Map");
        out.width = width_;
        out.height = height_;
        CopyPixels(static_cast<const uint8_t*>(map.pData), map.RowPitch, out);
        context_->Unmap(staging_.Get(), 0);
    }

    std::mutex mutex_;
    ComPtr<ID3D11Device> device_;
    ComPtr<ID3D11DeviceContext> context_;
    wgc::GraphicsCaptureItem item_{nullptr};
    wgc::Direct3D11CaptureFramePool pool_{nullptr};
    wgc::GraphicsCaptureSession session_{nullptr};
    wgc::Direct3D11CaptureFrame frame_{nullptr};
    winrt::Windows::Graphics::SizeInt32 size_{};
    winrt::handle arrived_{CreateEventW(nullptr, FALSE, FALSE, nullptr)};
    HMONITOR monitor_ = nullptr;
    std::atomic<bool> closed_ = false;
    ComPtr<ID3D11Texture2D> texture_;
    ComPtr<ID3D11ShaderResourceView> view_;
    ComPtr<ID3D11Texture2D> staging_;
    LUID luid_ = {};
    UINT level_ = 0;
    UINT width_ = 0;
    UINT height_ = 0;
};

// Намеренно не уничтожаем при выходе: к этому моменту WinRT уже может быть выгружен.
Capturer& capturer = *new Capturer;

class GrabWorker : public Napi::AsyncWorker {
public:
    GrabWorker(Napi::Env env, UINT timeout)
        : Napi::AsyncWorker(env), deferred_(Napi::Promise::Deferred::New(env)), timeout_(timeout) {}

    Napi::Promise Promise() const { return deferred_.Promise(); }

    void Execute() override {
        try {
            changed_ = capturer.Grab(timeout_, image_);
        } catch (const std::exception& error) {
            SetError(error.what());
        }
    }

    void OnOK() override {
        if (!changed_) {
            deferred_.Resolve(Env().Null());
            return;
        }
        Napi::Object frame = Napi::Object::New(Env());
        frame.Set("data", Napi::Buffer<uint8_t>::Copy(Env(), image_.rgba.data(), image_.rgba.size()));
        frame.Set("width", image_.width);
        frame.Set("height", image_.height);
        deferred_.Resolve(frame);
    }

    void OnError(const Napi::Error& error) override { deferred_.Reject(error.Value()); }

private:
    Napi::Promise::Deferred deferred_;
    UINT timeout_;
    Image image_;
    bool changed_ = false;
};

// grab(timeoutMs) -> Promise<{data: RGBA, width, height} | null>
Napi::Value Grab(const Napi::CallbackInfo& info) {
    auto* worker = new GrabWorker(info.Env(), info[0].ToNumber().Uint32Value());
    Napi::Promise promise = worker->Promise();
    worker->Queue();
    return promise;
}

void Close(const Napi::CallbackInfo&) { capturer.Close(); }

Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("grab", Napi::Function::New(env, Grab));
    exports.Set("close", Napi::Function::New(env, Close));
    return exports;
}

}  // namespace

NODE_API_MODULE(screen_capture, Init)
