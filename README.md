# lswtcs64

A browser tool that builds an N64 version of LEGO Star Wars: The Complete Saga (Nintendo DS) from your own copy of
the DS game.

**Open the builder: https://metric-ambient.github.io/lswtcs64/**

This repository holds no game data. Everything the game needs (models, textures, levels, sounds, and text) is
converted from the DS ROM you select, inside your own browser. Your ROM is never uploaded.

## What you need

- Your own copy of the US version of the DS game as a ROM file. The builder checks it before it starts and accepts
  only the supported version.
- A desktop browser with at least 1 GB of free memory. Phones and tablets are not recommended.
- Time: the build can take up to an hour, and the page must stay open until it finishes.
- To play: an N64 with an Expansion Pak and a flash cartridge, or an N64 emulator.

## How to build

1. Open the builder page.
2. Select your DS ROM file.
3. Start the build and wait for it to finish.
4. Save the N64 ROM it gives you, and copy it to your flash cartridge or open it in your emulator.

## Reporting a problem

Open an issue on the [Issues page](https://github.com/metric-ambient/lswtcs64/issues). Please include:

- the builder version (shown at the top of the builder page),
- your browser and operating system,
- whether the problem happened while building or while playing,
- your flash cartridge or emulator, if it happened while playing,
- any error message, and what you did just before it happened.

## Credits

This builder and the ROM it makes are built with:

- [libdragon](https://github.com/DragonMinded/libdragon), the open-source N64 development library and tools
- [tiny3d](https://github.com/HailToDodongo/tiny3d), the 3D graphics library for libdragon
- [Pyodide](https://pyodide.org), [NumPy](https://numpy.org), and [Pillow](https://python-pillow.org), which run
  the asset converter in the browser
- [Poppins](https://github.com/itfoundry/Poppins), the font used in the menus
- The N64 button icons, adapted from ["Button icons (N64)"](https://www.ssbwiki.com/Category:Button_icons_(N64))
  by SmashWiki contributors under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) and shared
  under the same license

The full license texts of all included software are in [LICENSES.txt](LICENSES.txt).

## Disclaimer

This is an unofficial fan project. It is not affiliated with, endorsed by, or connected to the LEGO Group,
Lucasfilm, Warner Bros. Games, TT Games, or Nintendo. All trademarks belong to their respective owners. No game
files are distributed: you need your own copy of the game.

This software is provided as is, without warranty of any kind.
