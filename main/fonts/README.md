# StickS3 display font

`sticks3-font.bin` packs the 8×16 and 16×16 glyphs from the GNU Unifont 16.0.04 BMP release. Redistribution uses the [SIL Open Font License 1.1](OFL-1.1.txt).

Copyright © 1998–2025 Roman Czyborra, Paul Hardy, Qianqian Fang, Andrew Miller, Johnnie Weaver, David Corbett, Nils Moskopp, Rebecca Bettencourt, Ho-Seok Ee, et al.

To regenerate the font, download [unifont-16.0.04.hex.gz](https://unifoundry.com/pub/unifont/unifont-16.0.04/font-builds/unifont-16.0.04.hex.gz) and run:

```sh
python3 scripts/pack-sticks3-font.py unifont-16.0.04.hex.gz main/fonts/sticks3-font.bin
```
