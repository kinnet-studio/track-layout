# track-layout Godot binary packages

Godot addons are independently released as `godot-vMAJOR.MINOR.PATCH` tags. They
contain a .gdextension descriptor, package metadata with the source commit, and
native libraries for Linux x86-64, Windows x86-64, macOS arm64 and macOS x86-64.
The release also includes a SHA-256 checksum. No Rust installation is necessary
to use a precompiled release.

Download `track-layout-godot-v0.3.0.zip` and its checksum from the corresponding
GitHub Release, verify the checksum, and extract the addons directory into your
Godot project. Open the project in Godot 4.3 or later. The release tests run
against Godot 4.3; newer engine versions are not automatically guaranteed.

## Release workflow

- A pull request touching native source or release code compiles and runs the
  Godot parity fixtures, turnout geometry checks and the track graph and laying
  scenario on all four native runners; the assembled ZIP is uploaded as the
  `godot-addon-package` Actions artifact.
- Merging the release workflow to main publishes the initial crate version.
  For subsequent releases, bump the version in `rust/godot/Cargo.toml` and merge
  to main, or manually run the workflow on main to retry.
- The publish job runs only after every native test and package test passes.
  Existing releases are not overwritten. Releases are separate from the web
  packages; no web deployment occurs.
- GDExtensions are not signed/notarized installers. A macOS distribution may
  need signing/notarization when exporting a final application.

The release pins the source commit, and `rust/Cargo.lock` pins every Cargo
dependency: each platform build uses `--locked`, which fails instead of
resolving other versions.
