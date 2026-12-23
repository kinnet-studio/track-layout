# track-layout Godot binary packages

Godot addons are independently released as `godot-vMAJOR.MINOR.PATCH` tags. They
contain a .gdextension descriptor, package metadata with the source commit, and
libraries for Linux x86-64, Windows x86-64, macOS arm64, macOS x86-64 and web
exports.
The release also includes a SHA-256 checksum. No Rust installation is necessary
to use a precompiled release.

Download `track-layout-godot-v0.4.0.zip` and its checksum from the corresponding
GitHub Release, verify the checksum, and extract the addons directory into your
Godot project. Open the project in Godot 4.3 or later. The release tests run
against Godot 4.3; newer engine versions are not automatically guaranteed.

## Release workflow

- A pull request touching native source or release code compiles and runs the
  Godot parity fixtures, turnout geometry checks and the track graph and laying
  scenario on all four native runners, and on the web library in Chromium and
  Firefox; the assembled ZIP is uploaded as the
  `godot-addon-package` Actions artifact.
- Merging the release workflow to main publishes the initial crate version.
  For subsequent releases, bump the version in `rust/godot/Cargo.toml` and merge
  to main, or manually run the workflow on main to retry.
- The publish job runs only after every native test and package test passes.
  Existing releases are not overwritten. Releases are separate from the web
  packages; no web deployment occurs.
- GDExtensions are not signed/notarized installers. A macOS distribution may
  need signing/notarization when exporting a final application.

## Web exports

The web library needs Godot 4.3's export preset for the web with **Extensions
Support** on and **Thread Support** off. An export without threads runs on any
web host; there is no library for exports with threads. Support for the web in
the Rust bindings is experimental, so the tools are pinned: `build_web.sh` says
which Rust nightly and Emscripten version it needs, and why.

```bash
GODOT4_BIN=/path/to/godot rust/release/build_web.sh
python rust/release/package_release.py test web-wasm32 /tmp/stage
```

The test needs Playwright with Chromium and Firefox in `rust/bench-tools`, as
the workflow installs them, and a screen for Firefox (`xvfb-run` will do).

The release pins the source commit, and `rust/Cargo.lock` pins every Cargo
dependency: each platform build uses `--locked`, which fails instead of
resolving other versions.
