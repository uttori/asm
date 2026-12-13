# Native Aseprite fixtures

Aseprite 1.3.18.6 on arm64 produced these files. The tests read them independently
of the encoder and compare each rendered frame with the editor's PNG or sprite sheet.

The transform fixture covers rectangular 3×5 tiles, distinct tile IDs with identical
pixels, blank tiles and a separate empty-cell sentinel. These fixtures exercise decoding
and rendering. They do not cover editor painting modes or authorize asset imports.
