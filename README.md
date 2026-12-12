# encore-onnxruntime

ONNX Runtime built from source for [Encore](https://github.com/lagmoellertim/encore), for six
targets, with the same version, patches and Dawn revision everywhere:

| Target | Execution providers | Runner |
|---|---|---|
| `aarch64-apple-darwin` | CPU, WebGPU (Metal), CoreML | `macos-15` |
| `x86_64-apple-darwin` | CPU, WebGPU (Metal), CoreML | `macos-15-intel` |
| `x86_64-pc-windows-msvc` | CPU, WebGPU (D3D12) | `windows-2025` |
| `aarch64-pc-windows-msvc` | CPU, WebGPU (D3D12) | `windows-11-arm` (native; cross-compiling breaks the DirectX Shader Compiler build) |
| `x86_64-unknown-linux-gnu` | CPU, WebGPU (Vulkan) | `ubuntu-24.04` |
| `aarch64-unknown-linux-gnu` | CPU, WebGPU (Vulkan) | `ubuntu-24.04-arm` |

macOS builds target macOS 13.4 (ONNX Runtime's WebGPU code needs `std::to_chars` for floats, which macOS has from 13.3). x86_64 builds don't force AVX2 (ONNX Runtime's MLAS picks its
kernels at run time), so they run on older CPUs too.

## Using a build

Each release has `onnxruntime-<target>.tgz` and `SHA256SUMS`. An archive holds the static
`onnxruntime` library, Dawn as a shared library (`libwebgpu_dawn.dylib`, `libwebgpu_dawn.so` or
`webgpu_dawn.dll`), `BUILD-INFO.json` and the licences. Unpack it and point
[`ort`](https://github.com/pykeio/ort) at the folder:

```sh
ORT_LIB_PATH=/path/to/unpacked ORT_SKIP_DOWNLOAD=1 cargo build
```

With a user-provided build `ort-sys` links only `onnxruntime` itself, so the crate using `ort`
also links Dawn (`cargo:rustc-link-lib=webgpu_dawn`, plus the search path) and ships the Dawn
library next to the executable.

The ONNX Runtime version must match the one the `ort` release expects (`ort` 2.0.0-rc.15:
ONNX Runtime 1.31).

## Building

- **Release:** bump `versions.json` (and the patches if needed), commit, and push a tag
  `v<onnxruntime version>-encore.<n>`, e.g. `v1.31.0-encore.1`. The workflow builds all six
  targets, attests them and publishes the release with `SHA256SUMS`.
- **Test build:** run the Build workflow by hand (all targets or a comma-separated list); the
  archives are kept as workflow artifacts and nothing is published.
- **Locally:** `deno run -A src/build.ts -t aarch64-apple-darwin -A aarch64 -N --webgpu --coreml`
  (about 15 GB of disk while building). See `targets.json` for the
  other targets' arguments.

## Caching

Every build uses ccache, kept in the GitHub Actions cache per build name (1.2 GB each, inside the
repository's 10 GB), so a rebuild after a small change mostly reuses the previous objects; a failed
build still saves what it compiled. macOS and Linux build with Ninja and ccache as the compiler
launcher. Windows builds with Visual Studio's generator on both architectures (with Ninja,
KleidiAI's assembly reaches `armasm64` unpreprocessed), and MSBuild uses a copy of ccache named
`cl.exe` as its compiler. Release builds carry no debug info (with it in every object the
bundled Windows library passes `lib.exe`'s 4 GB limit).

## Experimental builds

Entries in `targets.json` with `"experimental": true` are left out of `all` and of releases;
build them by name. `aarch64-apple-darwin-static-dawn` compiles Dawn into the static library
(`--static-dawn`) instead of shipping it as a shared library, to find out whether that links and
runs. A program linking it also links the Metal, QuartzCore and IOSurface frameworks itself.

## Patches

`src/patches/all/*.patch` is applied in name order to every build. The current set is pyke's; the
CUDA, TensorRT and MIGraphX ones are no-ops for these builds and kept so pyke's set can be
merged when it changes (`git remote add upstream https://github.com/pykeio/ort-artifacts`).

## Licence

Build scripts: Apache-2.0 (see `LICENSE` and `NOTICE`). The archives contain ONNX Runtime (MIT)
and Dawn (BSD-3-Clause).
