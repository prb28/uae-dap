; Boot block: loads the program at $40000 without AmigaDOS. Its checksum is set by the test.
        dc.b    "DOS",0
        dc.l    0
        dc.l    880
        move.w  #2,28(a1)               ; CMD_READ of trackdisk.device
        move.l  #512,36(a1)
        move.l  #$40000,40(a1)
        move.l  #1024,44(a1)
        jsr     -456(a6)                ; DoIO
        jmp     $40000
