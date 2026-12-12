// Builds ONNX Runtime as one static library (plus Dawn as a shared library when WebGPU is on)
// and packs it into dist/onnxruntime-<target>.tgz for `ort`'s ORT_LIB_PATH.
//
// Based on pyke's ort-artifacts (https://github.com/pykeio/ort-artifacts, Apache-2.0), trimmed to
// the CPU, WebGPU and CoreML execution providers Encore uses.

import { exists } from '@std/fs';
import { join } from '@std/path';

import { cpus, arch as getArch, platform as getPlatform } from 'node:os';

import { Command, EnumType } from '@cliffy/command';
import $ from '@david/dax';

const hostArch = getArch() as 'x64' | 'arm64';
const platform = getPlatform() as 'win32' | 'darwin' | 'linux';

const TARGET_ARCHITECTURE_TYPE = new EnumType([ 'x86_64', 'aarch64' ]);

const root = Deno.cwd();
const versions = JSON.parse(await Deno.readTextFile(join(root, 'versions.json')));
const ort = versions.onnxruntime as { version: string; tag: string; commit: string };

await new Command()
	.name('build')
	.type('target-arch', TARGET_ARCHITECTURE_TYPE)
	.option('-t, --target <triple:string>', 'Rust target triple, names the archive', { required: true })
	.option('-A, --arch <arch:target-arch>', 'Target architecture', { default: 'x86_64' })
	.option('--webgpu', 'Enable the WebGPU execution provider (builds Dawn)')
	.option('--coreml', 'Enable the CoreML execution provider (macOS)')
	.option('--static-dawn', 'Compile Dawn into the static library instead of a shared library', { depends: [ 'webgpu' ] })
	.option('-n, --name <name:string>', 'Archive name, default: the target')
	.option('-N, --ninja', 'Build with Ninja')
	.option('--vs2026', 'Use the Visual Studio 2026 generator')
	.option('--debug', 'Debug build')
	.action(async options => {
		const onnxruntimeRoot = join(root, 'onnxruntime');

		// Fresh shallow clone of the pinned tag; check it is the commit versions.json names.
		if (await exists(onnxruntimeRoot)) {
			$.cd(onnxruntimeRoot);
			const head = (await $`git rev-parse HEAD`.text()).trim();
			$.cd(root);
			if (head !== ort.commit) {
				await Deno.remove(onnxruntimeRoot, { recursive: true });
			}
		}
		if (!await exists(onnxruntimeRoot)) {
			await $`git clone https://github.com/microsoft/onnxruntime --recursive --depth 1 --branch ${ort.tag}`;
		}
		$.cd(onnxruntimeRoot);
		const head = (await $`git rev-parse HEAD`.text()).trim();
		if (head !== ort.commit) {
			throw new Error(`${ort.tag} is ${head}, versions.json pins ${ort.commit}`);
		}
		await $`git reset --hard HEAD`;
		await $`git clean -fdx`;

		const patchDir = join(root, 'src', 'patches', 'all');
		const patches = (await Array.fromAsync(Deno.readDir(patchDir)))
			.filter(e => e.isFile && e.name.endsWith('.patch'))
			.map(e => e.name)
			.sort();
		for (const patch of patches) {
			await $`git apply ${join(patchDir, patch)} --ignore-whitespace --recount --verbose`;
			console.log(`applied ${patch}`);
		}
		$.cd(root);

		const env = { ...Deno.env.toObject() };
		const args: string[] = [];
		const compilerFlags: string[] = [];

		if (platform === 'linux') {
			env.CC = 'clang-21';
			env.CXX = 'clang++-21';
		} else if (platform === 'win32') {
			// Visual Studio's generator on both architectures: with Ninja, KleidiAI's .S files reach
			// armasm64 unpreprocessed (and with /arch:armv8.2, which it rejects).
			args.push('-G', options.vs2026 ? 'Visual Studio 18 2026' : 'Visual Studio 17 2022');
			args.push('-A', options.arch === 'aarch64' ? 'ARM64' : 'x64');
			// No debug info (ONNX Runtime's default for Release): a shared PDB would defeat ccache, and
			// debug info in every object makes the bundled library pass lib.exe's 4 GB limit. MSBuild
			// would still add /Zi by default; Directory.Build.targets turns that off.
			// No precompiled headers: ccache can't cache the files that use them (236 calls).
			args.push('-DCMAKE_DISABLE_PRECOMPILE_HEADERS=ON');
			if (options.arch === 'aarch64' && hostArch !== 'arm64') {
				args.push('-Donnxruntime_CROSS_COMPILING=ON');
				compilerFlags.push('-D_SILENCE_ALL_CXX23_DEPRECATION_WARNINGS');
			}
		}

		if (platform === 'darwin') {
			args.push(`-DCMAKE_OSX_ARCHITECTURES=${options.arch === 'aarch64' ? 'arm64' : 'x86_64'}`);
			args.push(`-DCMAKE_OSX_DEPLOYMENT_TARGET=${versions.macosDeploymentTarget}`);
			if (options.coreml) {
				args.push('-Donnxruntime_USE_COREML=ON');
			}
		}

		if (options.webgpu) {
			args.push('-Donnxruntime_USE_WEBGPU=ON');
			args.push('-Donnxruntime_ENABLE_DELAY_LOADING_WIN_DLLS=OFF');
			args.push('-Donnxruntime_USE_EXTERNAL_DAWN=OFF');
			args.push(`-Donnxruntime_BUILD_DAWN_SHARED_LIBRARY=${options.staticDawn ? 'OFF' : 'ON'}`);
		}

		// The static CRT would clash with Rust's default (dynamic) one.
		if (platform === 'win32') {
			args.push('-DONNX_USE_MSVC_STATIC_RUNTIME=OFF');
			args.push('-Dprotobuf_MSVC_STATIC_RUNTIME=OFF');
			args.push('-Dgtest_force_shared_crt=ON');
			args.push('-DCMAKE_MSVC_RUNTIME_LIBRARY=MultiThreadedDLL');
			compilerFlags.push('-D_CRT_SECURE_NO_WARNINGS');
			// https://github.com/microsoft/onnxruntime/pull/21005
			compilerFlags.push('-D_DISABLE_CONSTEXPR_MUTEX_CONSTRUCTOR');
		}

		args.push('-Donnxruntime_BUILD_UNIT_TESTS=OFF');
		args.push(`-Donnxruntime_USE_KLEIDIAI=${options.arch === 'aarch64' ? 'ON' : 'OFF'}`);
		args.push('-Donnxruntime_CLIENT_PACKAGE_BUILD=ON');
		// No global AVX2 (pyke builds with -march=x86-64-v3 / /arch:AVX2): MLAS picks AVX2 and
		// AVX-512 kernels at run time, and the rest of the build stays runnable on older x86_64 CPUs.

		// ccache when it is installed (CI sets it up).
		if ((await $`ccache --version`.quiet().noThrow()).code === 0) {
			if (platform === 'win32') {
				// MSBuild takes no compiler launcher: give it ccache named cl.exe as its compiler, which
				// runs the real cl.exe from PATH (https://github.com/ccache/ccache/wiki/MS-Visual-Studio).
				const ccache = (await $`where.exe ccache`.text()).split(/\r?\n/)[0].trim();
				const clDir = join(root, 'artifact', 'ccache-cl');
				await Deno.mkdir(clDir, { recursive: true });
				await Deno.copyFile(ccache, join(clDir, 'cl.exe'));
				args.push(`-DCMAKE_VS_GLOBALS=CLToolExe=cl.exe;CLToolPath=${clDir};TrackFileAccess=false;UseMultiToolTask=true`);
			} else {
				args.push('-DCMAKE_C_COMPILER_LAUNCHER=ccache', '-DCMAKE_CXX_COMPILER_LAUNCHER=ccache');
			}
		}

		if (compilerFlags.length > 0) {
			args.push(`-DCMAKE_C_FLAGS=${compilerFlags.join(' ')}`);
			args.push(`-DCMAKE_CXX_FLAGS=${compilerFlags.join(' ')}`);
		}
		if (options.ninja && platform !== 'win32') {
			args.push('-G', 'Ninja');
		}

		console.log((await $`cmake --version`.text()).split('\n')[0]);
		const buildConfig = options.debug ? 'Debug' : 'Release';
		const installDir = join(root, 'artifact', 'onnxruntime');
		await $`cmake -S ${join(root, 'src', 'static-build')} -B build -D CMAKE_BUILD_TYPE=${buildConfig} -DCMAKE_CONFIGURATION_TYPES=${buildConfig} -DCMAKE_INSTALL_PREFIX=${installDir} -DONNXRUNTIME_SOURCE_DIR=${onnxruntimeRoot} --compile-no-warning-as-error ${args}`
			.env(env);
		await $`cmake --build build --config ${buildConfig} --parallel ${cpus().length}`;
		await $`cmake --install build --config ${buildConfig}`;

		// Package: the libraries at the top of the archive (what ORT_LIB_PATH points at), and the notices.
		const pkg = join(root, 'artifact', 'package');
		await Deno.mkdir(join(pkg, 'licenses'), { recursive: true });
		for await (const entry of Deno.readDir(join(installDir, 'lib'))) {
			if (entry.isFile) {
				await Deno.copyFile(join(installDir, 'lib', entry.name), join(pkg, entry.name));
			}
		}
		await Deno.copyFile(join(onnxruntimeRoot, 'LICENSE'), join(pkg, 'licenses', 'onnxruntime-LICENSE.txt'));
		await Deno.copyFile(join(onnxruntimeRoot, 'ThirdPartyNotices.txt'), join(pkg, 'licenses', 'onnxruntime-ThirdPartyNotices.txt'));
		if (options.webgpu) {
			const dawnLicense = join(root, 'build', '_deps', 'dawn-src', 'LICENSE');
			if (await exists(dawnLicense)) {
				await Deno.copyFile(dawnLicense, join(pkg, 'licenses', 'dawn-LICENSE.txt'));
			} else {
				console.warn(`Dawn licence not found at ${dawnLicense}`);
			}
		}
		await Deno.writeTextFile(join(pkg, 'BUILD-INFO.json'), JSON.stringify({
			target: options.target,
			onnxruntime: ort,
			webgpu: !!options.webgpu,
			staticDawn: !!options.staticDawn,
			coreml: !!options.coreml,
			patches
		}, null, '\t') + '\n');

		await Deno.mkdir(join(root, 'dist'), { recursive: true });
		const archive = join(root, 'dist', `onnxruntime-${options.name ?? options.target}.tgz`);
		await $`tar -czf ${archive} -C ${pkg} .`;
		console.log(`wrote ${archive}`);
		console.log((await $`ls -la ${pkg}`.text()));
	})
	.parse(Deno.args);
