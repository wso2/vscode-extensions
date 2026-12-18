# Bundled runtime files

Files in `<platform>-<arch>/` are copied next to the managed hurl binary on that
platform (see `BUNDLED_RUNTIME_ROOT` in `src/hurl/hurl-binary-manager.ts`).

## win32-x64/vcruntime140.dll

Hurl's Windows build (`hurl-<version>-x86_64-pc-windows-msvc.zip`), and every
DLL it ships with (`libcurl.dll`, `libxml2.dll`, `nghttp2.dll`, `zlib1.dll`,
`iconv-2.dll`), imports `VCRUNTIME140.dll` from the Microsoft Visual C++
runtime. Windows does not include it, so on a machine without the Visual C++
Redistributable `hurl.exe` exits with `0xC0000135` (STATUS_DLL_NOT_FOUND)
before printing anything. Their other imports are Windows system DLLs or the
Universal CRT (`api-ms-win-crt-*`), which ships with Windows 10 and later.
Nothing imports `msvcp140.dll` or `vcruntime140_1.dll`.

Placing the DLL in the executable's folder (app-local deployment, which
Microsoft supports for the Visual C++ runtime) lets hurl run without installing
the redistributable, which needs admin rights.

| | |
|---|---|
| File version | 14.51.36247.0 |
| SHA-256 | `d1f4225df2cd877dbf130d5668a021dce3f94118455ff5ec952061c30afc9ce7` |
| Signed by | Microsoft Corporation (Microsoft Windows Software Compatibility Publisher, chained to Microsoft Root Certificate Authority 2011) |
| Taken from | `python-3.14.11-embed-amd64.zip` from python.org |

The runtime is backward compatible, so this DLL must be at least as new as the
MSVC toolset hurl was built with. When updating the managed hurl version,
check that this DLL still exports every function the new hurl binaries import
from `VCRUNTIME140.dll`.

Redistribution: see
[Redistributing Visual C++ files](https://learn.microsoft.com/en-us/cpp/windows/redistributing-visual-cpp-files).
