; 64 KiB HiROM test game for the BT download host. All executable game code
; runs in bank $C0 so live CPU traces distinguish it from the bank-zero loader.
hirom
arch 65816
.smart off
incsrc "../source/defines.asm"

PlayerX = $20
StarX   = $21
Score   = $22
Delay   = $23
Rail    = $41C0 ; BG1 map row 14, in VRAM words

org $C00000
fillbyte $00
fill $A000

Reset:
  JML Game
Game:
  SEI
  CLC
  XCE
  CLD
  REP #$10
  SEP #$20
  LDX.w #$01FF
  TXS
  ; Select data bank zero for absolute MMIO on both entry paths.
  LDA.b #$00
  PHA
  PLB
  REP #$20
  LDA.w #$0000
  TCD
  SEP #$20
  LDA.b #$80
  STA.w INIDISP
  STZ.w NMITIMEN
  STZ.w HDMAEN
  STZ.w BGMODE
  STZ.w MOSAIC
  STZ.w BG12NBA
  STZ.w BG1HOFS
  STZ.w BG1HOFS
  STZ.w BG1VOFS
  STZ.w BG1VOFS
  STZ.w CGADSUB
  STZ.w TMW
  STZ.w TS
  LDA.b #$40
  STA.w BG1SC
  LDA.b #$01
  STA.w TM
  LDA.b #$80
  STA.w VMAIN
  STZ.w CGADD
  LDX.w #$0000
LoadPalette:
  LDA.l Colors,x
  STA.w CGDATA
  INX
  CPX.w #8
  BNE LoadPalette
  LDX.w #$0000
  STX.w VMADDL
LoadTiles:
  LDA.l Tiles,x
  STA.w VMDATAL
  INX
  LDA.l Tiles,x
  STA.w VMDATAH
  INX
  CPX.w #(TilesEnd-Tiles)
  BNE LoadTiles
  LDX.w #$4000
  STX.w VMADDL
  LDX.w #1024
ClearMap:
  STZ.w VMDATAL
  STZ.w VMDATAH
  DEX
  BNE ClearMap
  ; Each static label is a VRAM word address followed by tile IDs and $FF.
  LDX.w #$0000
NextLabel:
  REP #$20
  LDA.l Labels,x
  BEQ LabelsDone
  STA.w VMADDL
  INX
  INX
  SEP #$20
WriteLabel:
  LDA.l Labels,x
  INX
  CMP.b #$FF
  BEQ NextLabel
  STA.w VMDATAL
  STZ.w VMDATAH
  BRA WriteLabel
LabelsDone:
  SEP #$20
  LDA.b #12
  STA.b PlayerX
  LDA.b #14
  STA.b StarX
  STZ.b Score
  STZ.b Delay
  JSR.w (DrawPieces & $FFFF)
  LDA.b #1
  STA.w NMITIMEN
  LDA.b #15
  STA.w INIDISP
  ; A WRAM signature lets the Uttori debugger independently confirm this entry.
  REP #$20
  LDA.w #$5442
  STA.l $7E1F00
  LDA.w #$4B4F
  STA.l $7E1F02
  SEP #$20
Frame:
  ; Wait for a complete joypad scan before editing VRAM during vblank.
  LDA.w HVBJOY
  AND.b #1
  BEQ Frame
PadBusy:
  LDA.w HVBJOY
  AND.b #1
  BNE PadBusy
  LDA.b Delay
  BEQ Move
  DEC.b Delay
  BRA Frame
Move:
  LDA.w JOY1H
  AND.b #3
  BEQ Frame
  CMP.b #1
  BEQ Right
  CMP.b #2
  BNE Frame
  LDA.b PlayerX
  CMP.b #2
  BEQ Frame
  JSR.w (ErasePlayer & $FFFF)
  DEC.b PlayerX
  BRA CheckCatch
Right:
  LDA.b PlayerX
  CMP.b #29
  BEQ Frame
  JSR.w (ErasePlayer & $FFFF)
  INC.b PlayerX
CheckCatch:
  LDA.b #5
  STA.b Delay
  LDA.b PlayerX
  CMP.b StarX
  BNE Redraw
  INC.b Score
  LDA.b Score
  CMP.b #10
  BNE NewStar
  STZ.b Score
NewStar:
  REP #$20
  LDA.b Score
  AND.w #$00FF
  TAX
  SEP #$20
  LDA.l StarPositions,x
  STA.b StarX
Redraw:
  JSR.w (DrawPieces & $FFFF)
  JMP.w (Frame & $FFFF)

; A contains the column. Each write addresses one tile on the playfield rail.
RailAddress:
  REP #$20
  AND.w #$00FF
  CLC
  ADC.w #Rail
  STA.w VMADDL
  SEP #$20
  RTS
ErasePlayer:
  LDA.b PlayerX
  JSR.w (RailAddress & $FFFF)
  STZ.w VMDATAL
  STZ.w VMDATAH
  RTS
DrawPieces:
  LDA.b StarX
  JSR.w (RailAddress & $FFFF)
  LDA.b #2
  STA.w VMDATAL
  STZ.w VMDATAH
  LDA.b PlayerX
  JSR.w (RailAddress & $FFFF)
  LDA.b #1
  STA.w VMDATAL
  STZ.w VMDATAH
  LDX.w #$4274
  STX.w VMADDL
  LDA.b Score
  CLC
  ADC.b #DigitZero
  STA.w VMDATAL
  STZ.w VMDATAH
  RTS

Colors:
  dw $2024, $7FFF, $167F, $37E8
StarPositions:
  db 14,24,7,20,12,27,3,17,8,23

DigitZero = 20
Labels:
  dw $40A9
  db 6, 19, 0, 14, 12, 15, 13, 0, 16, 15, 14, 12, 15, 8, $FF ; BT LINK ONLINE
  dw $4129
  db 7, 5, 19, 7, 11, 0, 19, 11, 8, 0, 18, 19, 5, 17, $FF ; CATCH THE STAR
  dw $41E2
  db 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, $FF ; ============================
  dw $426C
  db 18, 7, 16, 17, 8, $FF ; SCORE
  dw $430A
  db 14, 8, 9, 19, 0, 4, 0, 17, 12, 10, 11, 19, $FF ; LEFT / RIGHT
  dw $0000

; Mode 0 planar tiles. Each row has one byte per bitplane.
Tiles:
  db $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00 ; empty
  db $00, $00, $00, $18, $00, $3C, $00, $7E, $00, $DB, $00, $18, $00, $24, $00, $00 ; player
  db $00, $00, $10, $10, $38, $38, $FE, $FE, $7C, $7C, $38, $38, $6C, $6C, $00, $00 ; star
  db $00, $55, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00, $00 ; rail
  db $00, $00, $04, $00, $04, $00, $08, $00, $10, $00, $20, $00, $40, $00, $40, $00 ; /
  db $00, $00, $38, $00, $44, $00, $44, $00, $7C, $00, $44, $00, $44, $00, $44, $00 ; A
  db $00, $00, $78, $00, $44, $00, $44, $00, $78, $00, $44, $00, $44, $00, $78, $00 ; B
  db $00, $00, $3C, $00, $40, $00, $40, $00, $40, $00, $40, $00, $40, $00, $3C, $00 ; C
  db $00, $00, $7C, $00, $40, $00, $40, $00, $78, $00, $40, $00, $40, $00, $7C, $00 ; E
  db $00, $00, $7C, $00, $40, $00, $40, $00, $78, $00, $40, $00, $40, $00, $40, $00 ; F
  db $00, $00, $3C, $00, $40, $00, $40, $00, $5C, $00, $44, $00, $44, $00, $3C, $00 ; G
  db $00, $00, $44, $00, $44, $00, $44, $00, $7C, $00, $44, $00, $44, $00, $44, $00 ; H
  db $00, $00, $38, $00, $10, $00, $10, $00, $10, $00, $10, $00, $10, $00, $38, $00 ; I
  db $00, $00, $44, $00, $48, $00, $50, $00, $60, $00, $50, $00, $48, $00, $44, $00 ; K
  db $00, $00, $40, $00, $40, $00, $40, $00, $40, $00, $40, $00, $40, $00, $7C, $00 ; L
  db $00, $00, $44, $00, $64, $00, $64, $00, $54, $00, $4C, $00, $4C, $00, $44, $00 ; N
  db $00, $00, $38, $00, $44, $00, $44, $00, $44, $00, $44, $00, $44, $00, $38, $00 ; O
  db $00, $00, $78, $00, $44, $00, $44, $00, $78, $00, $50, $00, $48, $00, $44, $00 ; R
  db $00, $00, $3C, $00, $40, $00, $40, $00, $38, $00, $04, $00, $04, $00, $78, $00 ; S
  db $00, $00, $7C, $00, $10, $00, $10, $00, $10, $00, $10, $00, $10, $00, $10, $00 ; T
  db $00, $00, $38, $00, $44, $00, $4C, $00, $54, $00, $64, $00, $44, $00, $38, $00 ; 0
  db $00, $00, $10, $00, $30, $00, $10, $00, $10, $00, $10, $00, $10, $00, $38, $00 ; 1
  db $00, $00, $38, $00, $44, $00, $04, $00, $08, $00, $10, $00, $20, $00, $7C, $00 ; 2
  db $00, $00, $78, $00, $04, $00, $04, $00, $38, $00, $04, $00, $04, $00, $78, $00 ; 3
  db $00, $00, $08, $00, $18, $00, $28, $00, $48, $00, $7C, $00, $08, $00, $08, $00 ; 4
  db $00, $00, $7C, $00, $40, $00, $40, $00, $78, $00, $04, $00, $04, $00, $78, $00 ; 5
  db $00, $00, $38, $00, $40, $00, $40, $00, $78, $00, $44, $00, $44, $00, $38, $00 ; 6
  db $00, $00, $7C, $00, $04, $00, $08, $00, $10, $00, $20, $00, $20, $00, $20, $00 ; 7
  db $00, $00, $38, $00, $44, $00, $44, $00, $38, $00, $44, $00, $44, $00, $38, $00 ; 8
  db $00, $00, $38, $00, $44, $00, $44, $00, $3C, $00, $04, $00, $04, $00, $38, $00 ; 9
TilesEnd:

org $C0FFC0
  db "BT STAR CATCHER      "
  db $21,$00,$06,$00,$01,$00,$00
  dw $FFFF,$0000
org $C0FFFC
  dw (Reset & $FFFF),$0000
