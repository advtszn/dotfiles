{
  description = "Global dev toolchain (runtimes); brew keeps apps and general CLI tools";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { nixpkgs, ... }:
    let
      pkgs = nixpkgs.legacyPackages.aarch64-darwin;
      jdk = pkgs.jdk25;
    in {
      packages.aarch64-darwin.default = pkgs.buildEnv {
        name = "global-toolchain";
        paths = [
          jdk
          (pkgs.maven.override { jdk_headless = jdk; })
        ];
      };
    };
}
