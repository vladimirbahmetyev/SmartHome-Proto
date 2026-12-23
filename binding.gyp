{
  "targets": [{
    "target_name": "screen_capture",
    "sources": ["native/capture.cc"],
    "include_dirs": ["<!@(node -p \"require('node-addon-api').include\")"],
    "libraries": ["d3d11.lib", "dxgi.lib", "user32.lib", "windowsapp.lib"],
    "defines": ["NAPI_VERSION=8", "NOMINMAX"],
    "msvs_settings": {"VCCLCompilerTool": {"ExceptionHandling": 1, "AdditionalOptions": ["/utf-8"]}}
  }]
}
