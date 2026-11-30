; Upload two different six-byte routines to $0200 through the stock IPL handshake.
lorom
arch 65816
org $008000
  sei
  ldx.b #$00
Upload:
  lda.w $2140
  cmp.b #$AA
  bne Upload
WaitReady:
  lda.w $2141
  cmp.b #$BB
  bne WaitReady
  stz.w $2142
  lda.b #$02
  sta.w $2143
  lda.b #$01
  sta.w $2141
  lda.b #$CC
  sta.w $2140
WaitStart:
  cmp.w $2140
  bne WaitStart
  ldy.b #$00
Send:
  lda.w Routines,x
  sta.w $2141
  tya
  sta.w $2140
WaitByte:
  cmp.w $2140
  bne WaitByte
  inx
  iny
  cpy.b #$06
  bne Send
  stz.w $2141
  lda.b #$07
  sta.w $2140
  cpx.b #$06
  beq Upload
Done:
  bra Done

org $009000
Routines:
arch spc700
base $0200
  MOV A,#$11
  INC A
  JMP $FFC0
base $0200
  MOV A,#$22
  MOV $F4,A
  BRA $0204
base off
arch 65816

org $00FFC0
  db "SPC700 CAPTURE ORACLE"
  db $20,$00,$05,$00,$01,$33,$00
  dw $FFFF,$0000
org $00FFFC
  dw $8000,$8000
