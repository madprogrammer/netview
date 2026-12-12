{
  description = "Netview network topology and telemetry";
  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs = {nixpkgs, ...}: {
    packages = nixpkgs.lib.genAttrs ["x86_64-linux" "aarch64-linux"] (system: {
      default = nixpkgs.legacyPackages.${system}.callPackage ./package.nix {};
    });
    nixosModules.default = import ./module.nix;
  };
}
