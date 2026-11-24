; ACT2 hardware oracle. Both CPUs call $C08000 with CXB=0 and CXB=1.
; The host copies a routine into I-RAM and requests NMI and IRQ after the SA-1 is ready.
sa1rom
arch 65816
org $008000
HostReset:
  sei
  lda.b #$ff
  sta.w $2229
  stz.w $3000
  stz.w $3001
  stz.w $3002
  stz.w $3003
  ldx.b #$02
CopyRam:
  lda.w RamCode,x
  sta.w $3100,x
  dex
  bpl CopyRam
  lda.b #$82
  sta.w $2204
  lda.b #$83
  sta.w $2206
  sta.w $2208
  stz.w $2203
  stz.w $2205
  lda.b #$10
  sta.w $2207
  jsl $c08000
  stz.w $2200
FirstCall:
  lda.w $3000
  beq FirstCall
  lda.b #$01
  sta.w $2220
  jsl $c08000
  sta.w $3001
Ready:
  lda.w $3002
  beq Ready
  lda.b #$10
  sta.w $2200
WaitNmi:
  lda.w $3003
  cmp.b #$01
  bne WaitNmi
  lda.b #$80
  sta.w $2200
WaitIrq:
  lda.w $3003
  cmp.b #$02
  bne WaitIrq
  stz.w $2200
Done:
  bra Done

RamCode:
  lda.b #$42
  rts

org $008200
Sa1Reset:
  clc
  xce
  rep #$30
  ldx.w #$07ff
  txs
  lda.w #$1234
  sep #$30
  lda.b #$ff
  sta.w $222a
  jsl $c08000
  sta.w $0000
WaitBank:
  lda.w $0001
  beq WaitBank
  jsl $c08000
  jsr $0100
  lda.b #$90
  sta.w $220a
  cli
  sta.w $0002
Idle:
  bra Idle

org $008300
Sa1Nmi:
  lda.b #$01
  sta.w $0003
  rti
org $008310
Sa1Irq:
  lda.b #$80
  sta.w $220b
  lda.b #$02
  sta.w $0003
  rti

org $018000
  lda.b #$11
  rtl
org $218000
  lda.b #$22
  rtl

org $00ffc0
  db "SA-1 CAPTURE ORACLE  "
  db $23,$35,$0b,$05,$01,$33,$00
  dw $ffff,$0000
org $00fffc
  dw HostReset
org $3fffff
  db $ff
