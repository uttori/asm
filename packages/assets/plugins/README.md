# Game asset plugins

Game plugins register formats that the assembler can use with `includeAsset`.
The [Secret of Mana guide](secret-of-mana/README.md) covers sprite atlases, shared
palettes, audio, compression, rooms and dialogue.

The portable codecs live in `packages/assets/src/secret-of-mana/`. The
`packages/game-secret-of-mana/` module registers those codecs for assembly,
editor previews and saved-file interchange.
