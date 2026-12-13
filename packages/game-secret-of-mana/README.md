# Secret of Mana integration

Private game registration for assembly, previews, native source conversion and saved-file interchange. Codec identifiers remain stable. Portable encoders and data models live in `#assets`; this module binds them to compiler and host contracts.

The CLI loads the bundled assembly plugin when a project selects `secret-of-mana` after `snes`. The private module is `#game-secret-of-mana`. Authoring hosts explicitly install the contributions from `./workflows`; preview hosts install `./preview`. `./source-host` runs the shared Git source workflow with this plugin preinstalled; the CLI and editor worker use it. Native conversion proves equivalent output against the current build. Saved-file interchange uses recorded baselines and reviewed publication; these authority models remain separate.

## Wave and oscillation tables

Edit the JSON integer array referenced by a `som.wave` include. Hover over the include in VS Code or choose **Open full asset preview** to plot each stored value against its index. The caption identifies the units. Displacement and palette cycles fit the vertical axis to their samples. Q8 tables use 256 for unit amplitude.

| Assembly `table` option         | Samples | What the reader uses                                                              |
| ------------------------------- | ------: | --------------------------------------------------------------------------------- |
| `motion`                        |     257 | Unsigned Q8 words over a quarter turn, including both endpoints                   |
| `ring`                          |     256 | All unsigned byte magnitudes for ring projection. Boss motion uses the first 246. |
| `boss`                          |     246 | The original boss-only layout used by earlier source generations                  |
| `reveal`                        |      73 | Signed Q8 words, every five degrees through 360°                                  |
| `sprite`                        |      65 | Unsigned Q8 words over a quarter turn for sprite effects                          |
| `flight-offset`                 |      16 | Signed pixel offsets by flight phase                                              |
| `flight-frame`                  |      16 | Frame selectors 0-2 by flight phase                                               |
| `globe-angle`, `globe-distance` | 64 each | Unsigned byte indexes and distances for the globe projection                      |
| `lich-palette`, `slime-palette` |  4 or 6 | Unsigned palette IDs in playback order                                            |

Each layout fixes the sample count and emits words in little-endian order. The optional `anchors` map binds interior labels to byte offsets, including the lookahead shared by the boss and ring readers.
