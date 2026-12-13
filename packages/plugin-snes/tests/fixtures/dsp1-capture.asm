; LoROM DSP-1 test. The header title selects the original DSP-1 microcode in ares.
lorom
org $008000
Reset:
  sei
  jsr Multiply
Done:
  bra Done

; Command $00 multiplies two signed Q15 words. Wait for RQM before each word.
org $008100
Multiply:
  jsr Ready
  lda.b #$00
  sta.l $308000
  jsr Ready
  lda.b #$00
  sta.l $308000
  lda.b #$40
  sta.l $308000
  jsr Ready
  lda.b #$00
  sta.l $308000
  lda.b #$C0
  sta.l $308000
  jsr Ready
  lda.l $308000
  sta.b $10
  lda.l $308000
  sta.b $11
  rts
Ready:
  lda.l $30C000
  bpl Ready
  rts

org $00FFC0
  db "PILOTWINGS           "
  db $20,$03,$05,$00,$01,$01,$00
  dw $FFFF,$0000
org $00FFFC
  dw $8000,$8000
