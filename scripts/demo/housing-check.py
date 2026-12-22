# blender -b "Bearing housing.blend" --python housing-check.py
# Checks the saved scene against the drawing. One PASS/FAIL line per requirement; exit code 1 if any fails.
# Parts are found by shape, not by name. 1 Blender unit is read as 1 mm only if the scene says so.
import bpy, bmesh, os, sys
from math import cos, sin, radians
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from bpy_extras.object_utils import world_to_camera_view

results = []


def check(name, ok, detail=""):
    results.append(ok)
    print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail else ""))


scene = bpy.context.scene
deps = bpy.context.evaluated_depsgraph_get()
MM = scene.unit_settings.scale_length * 1000
check("scene units are millimetres", abs(MM - 1) < 1e-6, f"1 unit = {MM:g} mm")


class Part:
    """One connected shell of an evaluated mesh, in world space."""

    def __init__(self, obj, verts, faces):
        self.obj = obj
        self.verts = verts
        self.faces = faces
        self.lo = Vector([min(v[i] for v in verts) for i in range(3)])
        self.hi = Vector([max(v[i] for v in verts) for i in range(3)])
        self.size = self.hi - self.lo
        self.centre = (self.hi + self.lo) / 2
        bm = bmesh.new()
        made = [bm.verts.new(v) for v in verts]
        for f in faces:
            try:
                bm.faces.new([made[i] for i in f])
            except ValueError:
                pass
        bm.normal_update()
        self.open_edges = sum(1 for e in bm.edges if len(e.link_faces) != 2)
        self.volume = abs(bm.calc_volume(signed=True))
        self.tree = BVHTree.FromBMesh(bm)
        bm.free()

    def inside(self, p):
        """Parity of ray crossings, voted over three skew directions."""
        votes = 0
        for d in ((0.5773, 0.5771, 0.5777), (-0.63, 0.41, 0.659), (0.21, -0.91, -0.357)):
            d = Vector(d).normalized()
            origin, hits = Vector(p), 0
            while hits < 200:
                hit = self.tree.ray_cast(origin, d)[0]
                if hit is None:
                    break
                hits += 1
                origin = hit + d * 1e-4
            votes += hits % 2
        return votes >= 2


def shells(obj):
    ev = obj.evaluated_get(deps)
    me = ev.to_mesh()
    verts = [ev.matrix_world @ v.co for v in me.vertices]
    faces = [list(p.vertices) for p in me.polygons]
    ev.to_mesh_clear()
    parent = list(range(len(verts)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for f in faces:
        for i in f[1:]:
            parent[root(i)] = root(f[0])
    groups = {}
    for f in faces:
        groups.setdefault(root(f[0]), []).append(f)
    for group in groups.values():
        index = {}
        for f in group:
            for i in f:
                index.setdefault(i, len(index))
        yield Part(obj, [verts[i] for i in index], [[index[i] for i in f] for f in group])


parts = [p for o in scene.objects if o.type == "MESH" and not o.hide_render for p in shells(o)]
parts.sort(key=lambda p: -p.volume)
housing = parts[0] if parts and parts[0].size.x > 1 else None
others = parts[1:] if housing else parts


def near(a, b, tol=0.25):
    return abs(a - b) <= tol


def points(spec):
    """spec: list of ((x, y, z), should_be_solid)."""
    if not housing:
        return False, "no housing"
    wrong = [tuple(round(c, 1) for c in p) for p, solid in spec if housing.inside(p) != solid]
    return not wrong, f"wrong at {wrong[:4]}" if wrong else f"{len(spec)} probes"


def probe(name, spec):
    check(name, *points(spec))


def polar(r, deg, z):
    return (r * cos(radians(deg)), r * sin(radians(deg)), z)


def ring(r, z, solid, angles=(22, 67, 112, 157, 202, 247, 292, 337)):
    return [(polar(r, a, z), solid) for a in angles]


h = housing
check("housing is one watertight solid", bool(h) and h.open_edges == 0, f"{h.open_edges} open edges" if h else "no mesh")
check("housing envelope 160 x 120 x 50", bool(h) and all(near(a, b) for a, b in zip(h.size, (160, 120, 50))),
      "x".join(f"{v:.2f}" for v in h.size) if h else "")
check("centred on the origin, underside at Z = 0",
      bool(h) and near(h.centre.x, 0) and near(h.centre.y, 0) and near(h.lo.z, 0),
      f"centre {h.centre.x:.2f},{h.centre.y:.2f} underside {h.lo.z:.2f}" if h else "")

probe("plate 14 thick", [((sx * 72, 20 * sy, 13.6), True) for sx in (-1, 1) for sy in (-1, 1)] +
      [((sx * 72, 20 * sy, 14.4), False) for sx in (-1, 1) for sy in (-1, 1)])
# Corner arc centres are at (+-64, +-44) for R16; probe each side of the arc on the diagonal.
probe("plate corners R16", [((sx * (64 + d), sy * (44 + d), 12), d < 11.314)
                            for sx in (-1, 1) for sy in (-1, 1) for d in (10.8, 11.8)])
probe("boss 80 diameter, top at 50", ring(39.3, 46, True) + ring(40.7, 46, False) + ring(33, 49.6, True))
probe("bearing seat 62 diameter x 16 deep", ring(30.4, 42, False) + ring(31.6, 42, True) +
      ring(27, 34.5, False) + ring(27, 33.5, True))
probe("bore 48 diameter, right through", ring(23.3, 20, False) + ring(24.7, 20, True) +
      [((0, 0, z), False) for z in (0.3, 10, 25, 33, 45)] + ring(22, 0.4, False) + ring(22, 13, False))

taps = [polar(35.5, 60 * k, 0) for k in range(6)]
spec = []
for x, y, _ in taps:
    for z in (39, 49):
        spec.append(((x, y, z), False))
    spec.append(((x, y, 37.3), True))
    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
        spec.append(((x + 2.6 * dx, y + 2.6 * dy, 44), False))
        spec.append(((x + 3.45 * dx, y + 3.45 * dy, 44), True))
probe("six holes 6 dia x 12 deep on PCD 71, first on +X", spec)

spec = []
for sx in (-1, 1):
    for sy in (-1, 1):
        x, y = 62 * sx, 44 * sy
        spec += [((x, y, 1), False), ((x, y, 13), False)]
        for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            spec += [((x + 5.0 * dx, y + 5.0 * dy, 4), False), ((x + 6.0 * dx, y + 6.0 * dy, 4), True),
                     ((x + 10.4 * dx, y + 10.4 * dy, 10), False), ((x + 11.6 * dx, y + 11.6 * dy, 10), True),
                     ((x + 8.5 * dx, y + 8.5 * dy, 7.4), True), ((x + 8.5 * dx, y + 8.5 * dy, 8.6), False)]
probe("four 11 dia holes at (+-62, +-44) with 22 dia x 6 counterbores", spec)

# Rib slope: from r = 58 at z = 14 to r = 40 at z = 42, so at r = 49 the rib top is at z = 28.9.
spec = []
for a in (0, 90, 180, 270):
    spec += [(polar(49, a, 24), True), (polar(49, a, 33), False), (polar(55, a, 16), True),
             (polar(55, a, 23), False), (polar(43, a, 34), True), (polar(60, a, 15), False)]
    c, s = cos(radians(a)), sin(radians(a))
    for off, solid in ((4.3, True), (-4.3, True), (5.8, False), (-5.8, False)):
        spec.append(((49 * c - off * s, 49 * s + off * c, 18), solid))
spec += [(polar(49, a, 18), False) for a in (45, 135, 225, 315)]
probe("four 10 mm ribs on +-X and +-Y, sloped from 116 dia to 80 dia", spec)

# Worked from the drawing: plate 265700 + boss 181000 + ribs 10400 - holes 12200 - seat 48300 - bore 61500 - taps 2000.
NOMINAL = 333100.0
check("housing volume within 1.5 % of the drawing's", bool(h) and abs(h.volume - NOMINAL) / NOMINAL < 0.015,
      f"{h.volume:.0f} mm3 against {NOMINAL:.0f}" if h else "")

# A bolt: hex head 18 across corners x 7 on a 10 shank, sitting in a counterbore. Head and shank may be one shell or two.
found = 0
for sx in (-1, 1):
    for sy in (-1, 1):
        here = [p for p in others if near(p.centre.x, 62 * sx, 0.5) and near(p.centre.y, 44 * sy, 0.5)]
        if not here:
            continue
        lo = min(p.lo.z for p in here)
        hi = max(p.hi.z for p in here)
        head = max(here, key=lambda p: max(p.size.x, p.size.y))
        across = max((Vector((v.x - 62 * sx, v.y - 44 * sy)).length for v in head.verts), default=0) * 2
        shank = min(max(p.size.x, p.size.y) for p in here)
        found += near(lo, 0, 0.6) and near(hi, 15, 0.6) and near(across, 18) and (len(here) == 1 or near(shank, 10))
check("four bolts seated in the counterbores (z 0 to 15, head 18 across corners)", found == 4, f"{found} of 4")


def surface(obj):
    for slot in obj.material_slots:
        m = slot.material
        if not m or not m.node_tree:
            continue
        b = next((n for n in m.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
        if b:
            c = b.inputs["Base Color"].default_value
            return b.inputs["Metallic"].default_value, (c[0] + c[1] + c[2]) / 3, b.inputs["Roughness"].default_value
    return None


bolts = [p for p in others if near(abs(p.centre.x), 62, 0.5) and near(abs(p.centre.y), 44, 0.5)]
alu = surface(h.obj) if h else None
steel = surface(bolts[0].obj) if bolts else None
check("housing material is metallic and light (aluminium)", bool(alu) and alu[0] > 0.9 and alu[1] > 0.3, str(alu and [round(v, 2) for v in alu]))
check("bolt material is metallic and darker (dark steel)", bool(steel) and steel[0] > 0.9 and bool(alu) and steel[1] < alu[1] * 0.6,
      str(steel and [round(v, 2) for v in steel]))

cam = scene.camera
if cam and h:
    seen = [world_to_camera_view(scene, cam, v) for v in h.verts]
    xs, ys = [p.x for p in seen], [p.y for p in seen]
    whole = min(xs) > 0 and max(xs) < 1 and min(ys) > 0 and max(ys) < 1 and min(p.z for p in seen) > cam.data.clip_start \
        and max(p.z for p in seen) < cam.data.clip_end
    span = max(max(xs) - min(xs), max(ys) - min(ys))
    check("camera shows the whole part, filling at least 40 % of the frame", whole and span >= 0.4, f"span {span:.2f}")
else:
    check("camera shows the whole part", False, "no camera or no housing")

png = os.path.join(os.path.dirname(bpy.data.filepath), "Bearing housing.png")
ok, detail = False, f"no {os.path.basename(png)} beside the .blend"
if bpy.data.filepath and os.path.exists(png):
    img = bpy.data.images.load(png)
    w, hgt = img.size
    px = img.pixels[:]
    lum = [(px[i] + px[i + 1] + px[i + 2]) / 3 for i in range(0, len(px), 4 * 97)]
    spread = sorted(lum)[int(len(lum) * 0.98)] - sorted(lum)[int(len(lum) * 0.02)]
    ok, detail = w >= 1200 and spread > 0.15, f"{os.path.basename(png)} {w}x{hgt}, tonal range {spread:.2f}"
check("a render is saved and is not black or flat", ok, detail)

print(f"\n{sum(results)} of {len(results)} passed")
sys.stdout.flush()
os._exit(0 if all(results) else 1)
