; The Cx4 owns cartridge ROM during a cache fill, so the S-CPU issues commands from WRAM.
lorom
org $008000
  sei
  ldx.b #$00
CopyHost:
  lda.w Host,x
  sta.w $0200,x
  inx
  cpx.b #(HostEnd-Host)
  bne CopyHost
  jmp.w $0200
Host:
  stz.w $7F49
  stz.w $7F4B
  stz.w $7F4D
  stz.w $7F4E
  lda.b #$01
  sta.w $7F51
  ldx.b #$00
  lda.b #$90
LoadPage:
  sta.w $7F4A
  stz.w $7F48
WaitForFill:
  lda.w $7F53
  bmi WaitForFill
  stz.w $7F4F
WaitForHalt:
  lda.w $7F53
  and.b #$40
  bne WaitForHalt
  lda.w $7F80
  sta.b $10,x
  inx
  cpx.b #$02
  beq Done
  lda.b #$92
  bra LoadPage
Done:
  bra Done
HostEnd:

; Independent HG51B words for LD A,#$11 / ADD A,#$03 / ST R0,A / HALT.
org $009000
  dw $6411,$8403,$E060,$FC00
; LD A,#$22 / XOR A,#$07 / ST R0,A / HALT.
org $009200
  dw $6422,$AC07,$E060,$FC00

org $00FFBF
  db $10
  db "CX4 CACHE TEST       "
  db $20,$F3,$05,$00,$01,$33,$00
  dw $FFFF,$0000
org $00FFFC
  dw $8000,$8000
