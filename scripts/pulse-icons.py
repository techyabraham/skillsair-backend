# Draws the Pulse app icons (a P in the SkillsAir green/yellow/red bars) into pulse-app/icons.
# pip install cairocffi && python3 scripts/pulse-icons.py pulse-app/icons
import cairocffi as cairo, math, sys
NAVY=(13/255,27/255,75/255)
COLS=[(0x33/255,0x99/255,0),(1,0xD6/255,0),(0xD5/255,0,0)]

def p_mask(ctx, s, ox, oy):
    # Geometric P on a 512 grid: stem 72 wide, bowl outer r=122, counter r=50.
    L, T, B, W = 139, 96, 416, 72
    cx, cy, R, r = L+130, 200, 104, 38
    def X(v): return ox + v*s
    def Y(v): return oy + v*s
    ctx.set_operator(cairo.OPERATOR_OVER); ctx.set_source_rgba(1,1,1,1)
    # stem with rounded bottom
    rad = W/2*s
    ctx.new_path(); ctx.rectangle(X(L), Y(T), W*s, (B-T)*s - rad); ctx.fill()
    ctx.new_path(); ctx.arc(X(L+W/2), Y(B)-rad, rad, 0, math.pi); ctx.fill()
    # bowl outer D
    ctx.new_path(); ctx.move_to(X(L), Y(cy-R)); ctx.line_to(X(cx), Y(cy-R))
    ctx.arc(X(cx), Y(cy), R*s, -math.pi/2, math.pi/2); ctx.line_to(X(L), Y(cy+R)); ctx.close_path(); ctx.fill()
    # counter
    ctx.set_operator(cairo.OPERATOR_CLEAR)
    ctx.new_path(); ctx.move_to(X(L+W), Y(cy-r)); ctx.line_to(X(cx), Y(cy-r))
    ctx.arc(X(cx), Y(cy), r*s, -math.pi/2, math.pi/2); ctx.line_to(X(L+W), Y(cy+r)); ctx.close_path(); ctx.fill()
    # the logo's gaps between its three bars
    gap=16
    band=(B-T-2*gap)/3
    for i in (1,2):
        y0=T+i*band+(i-1)*gap
        ctx.new_path(); ctx.rectangle(0, Y(y0), 10000, gap*s); ctx.fill()
    ctx.set_operator(cairo.OPERATOR_OVER)
    return T, B, gap, band

def render(size, scale, path, bg=True, mono=False, radius=0):
    S=size
    surf=cairo.ImageSurface(cairo.FORMAT_ARGB32,S,S); ctx=cairo.Context(surf)
    if bg:
        ctx.set_source_rgb(*NAVY)
        if radius:
            r=radius*S; ctx.new_path()
            ctx.arc(r,r,r,math.pi,1.5*math.pi); ctx.arc(S-r,r,r,1.5*math.pi,0); ctx.arc(S-r,S-r,r,0,.5*math.pi); ctx.arc(r,S-r,r,.5*math.pi,math.pi); ctx.fill()
        else: ctx.paint()
    s=S/512*scale; o=(S-512*s)/2
    m=cairo.ImageSurface(cairo.FORMAT_ARGB32,S,S); mc=cairo.Context(m); mc.set_antialias(cairo.ANTIALIAS_BEST)
    T,B,gap,band=p_mask(mc,s,o,o)
    if mono:
        ctx.set_source_rgb(1,1,1)
    else:
        g=cairo.ImageSurface(cairo.FORMAT_ARGB32,S,S); gc=cairo.Context(g)
        for i,c in enumerate(COLS):
            y0=o+(T+i*(band+gap)-gap/2)*s; gc.set_source_rgb(*c); gc.rectangle(0,y0,S,(band+gap)*s); gc.fill()
        ctx.set_source_surface(g)
    ctx.mask_surface(m)
    surf.write_to_png(path)

out=sys.argv[1]
render(512,1.0,f'{out}/icon-512.png')
render(192,1.0,f'{out}/icon-192.png')
render(512,0.74,f'{out}/maskable-512.png')
render(180,0.86,f'{out}/apple-touch-icon.png')
render(96,1.12,f'{out}/badge-96.png',bg=False,mono=True)
