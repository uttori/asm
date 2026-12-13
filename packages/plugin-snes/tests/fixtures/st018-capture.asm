; The stock ST018 returns its 32-bit data-ROM checksum, least significant byte first.
lorom
org $008000
Reset:
  sei
  jsr Checksum
Done:
  bra Done

org $008100
Checksum:
  lda.w $3804
  bpl Checksum
  lda.w $3800      ; Empty output latch before the command.
  lda.b #$F6
  sta.w $3802
  ldx.b #$00
WaitByte:
  lda.w $3804
  and.b #$01
  beq WaitByte
  lda.w $3800
  sta.b $10,x
  inx
  cpx.b #$04
  bne WaitByte
  rts

org $00FFBF
  db $02           ; SETA ARM/ST018 board subtype
  db "ST018 MAILBOX TEST   "
  db $20,$F5,$08,$01,$01,$33,$00
  dw $FFFF,$0000
org $00FFFC
  dw $8000,$8000

; The media loader recognizes the appended ARM firmware after a 256 KiB ROM boundary.
org $07FFFF
  db $FF
