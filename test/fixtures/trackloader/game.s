; Program debugged by trackloader.test.ts: the test uses the line numbers
; vlink needs the names .text and .data to write a raw binary
; Build: node build.js <folder of vasmm68k_mot_wasm.js and vlink_wasm.js>
        section .text,code
start:
        move.w  #$7fff,$dff09a          ; no interrupts: AmigaOS is stopped
        move.w  #$7fff,$dff096
        moveq   #0,d0
loop:
        addq.w  #1,d0
        bsr.s   save
        bra.s   loop
; The step over of the emulators stops up to 10 bytes after the call
        dcb.w   8,$4e71
save:
        lea     counter,a0
        move.w  d0,(a0)
        rts

        section .data,data
        dc.l    $12345678
counter:
        dc.w    0
