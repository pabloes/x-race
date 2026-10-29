"""
Turns a solid car mesh into the five models the scene drives.

    blender -b -noaudio --python tools/import-flying-car.py -- ~/Downloads/TheFlyingCar.stl

Output: models/flying-body-{0..7}.glb (one per livery) and models/flying-wheel-{fl,fr,rl,rr}.glb.

Run with Blender, not with python: the work here is decimation and boolean-ish surgery on
a 684k-triangle CAD mesh, and writing either by hand would be a worse version of what
Blender already does well. The source is an STL: no materials, no UVs, no separate parts,
one watertight shell with the wheels fused into the body. Everything below follows from
that.

 1. **Axes and scale.** STL has no convention; this one is X-long, Z-up with the nose at
    -X. It is rotated into the scene's frame (+Z forward, +Y up), scaled to the length of
    the collider in `shared/constants.ts`, and lowered so the origin sits at the chassis
    centre with the contact patch `RIDE_HEIGHT` below it.
 2. **The wheels are cut out** with a cylinder around each axle. They have to come off:
    the scene spins and steers them from the snapshot angles, and a wheel welded to the
    body cannot turn.
 3. **Both halves are sealed** afterwards. A cut through a solid leaves an open boundary,
    and an open boundary is a hole you can see through from inside the arch.
 4. **Painted by region**, since an STL carries no materials: the cabin is what sits above
    the waist, between the axles, facing the sky; the rim is what lies within a radius of
    the axle; everything else is paint, in one of the eight liveries.
 5. **Decimated** to a budget: the body to a few thousand triangles, each wheel to a few
    hundred, because eight cars on a grid is eight times whatever this costs.

Painting comes before decimating, and that order matters. A region test asks where the
centre of a triangle is; on the source mesh a triangle is a millimetre across and the
answer is the windscreen's real edge, while on the decimated mesh one triangle spans roof
and flank at once and the glass bleeds down the side in tongues. Paint first and the
collapse carries the assignment with it.
"""

import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

# --- the car this has to fit, from shared/constants.ts
LENGTH = 4.4
RIDE_HEIGHT = 0.65

# --- budgets
BODY_TRIS = 6000
WHEEL_TRIS = 700

# --- where the wheels are in the source, in metres after scaling
AXLE_Y = 0.449
WHEEL_RADIUS = 0.449
WHEELS = [('fl', -1, 1.350), ('fr', 1, 1.350), ('rl', -1, -1.540), ('rr', 1, -1.546)]

LIVERIES = [
    (0.75, 0.05, 0.08), (0.05, 0.30, 0.80), (0.95, 0.75, 0.05), (0.10, 0.65, 0.30),
    (0.60, 0.10, 0.70), (0.95, 0.45, 0.05), (0.10, 0.70, 0.75), (0.85, 0.85, 0.90)
]

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODELS = os.path.join(HERE, 'models')


def vertices(ob):
    co = np.empty(len(ob.data.vertices) * 3)
    ob.data.vertices.foreach_get('co', co)
    return co.reshape(-1, 3)


def place(ob):
    """Into the scene's frame: +Z forward, +Y up, origin at the chassis centre."""
    ob.data.transform(Matrix(((0, 1, 0, 0), (0, 0, 1, 0), (-1, 0, 0, 0), (0, 0, 0, 1))))
    co = vertices(ob)
    ob.data.transform(Matrix.Translation(Vector((
        -(co[:, 0].min() + co[:, 0].max()) / 2, -co[:, 1].min(), -(co[:, 2].min() + co[:, 2].max()) / 2
    ))))
    ob.data.transform(Matrix.Scale(LENGTH / (co[:, 2].max() - co[:, 2].min()), 4))
    ob.data.transform(Matrix.Translation(Vector((0, -RIDE_HEIGHT, 0))))


def cut_wheel(body, name, side, z0):
    """Separates everything inside the wheel's cylinder, on one side of the car."""
    axis_y = AXLE_Y - RIDE_HEIGHT
    bpy.ops.object.select_all(action='DESELECT')
    body.select_set(True)
    bpy.context.view_layer.objects.active = body
    bpy.ops.object.mode_set(mode='EDIT')
    bm = bmesh.from_edit_mesh(body.data)
    bm.faces.ensure_lookup_table()
    for face in bm.faces:
        face.select_set(False)
    for face in bm.faces:
        c = face.calc_center_median()
        if side * c.x < 0.58:
            continue
        if math.hypot(c.y - axis_y, c.z - z0) > WHEEL_RADIUS * 0.99:
            continue
        face.select_set(True)
    bmesh.update_edit_mesh(body.data)
    bpy.ops.mesh.separate(type='SELECTED')
    bpy.ops.object.mode_set(mode='OBJECT')
    wheel = [o for o in bpy.context.selected_objects if o is not body][-1]
    wheel.name = f'wheel-{name}'
    return wheel


def seal(ob):
    """Closes the boundary the cut left, and points every normal outwards."""
    bpy.ops.object.select_all(action='DESELECT')
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.mode_set(mode='EDIT')
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.mesh.remove_doubles(threshold=0.0008)
    bpy.ops.mesh.select_all(action='DESELECT')
    bpy.ops.mesh.select_non_manifold(extend=False, use_boundary=True, use_multi_face=False,
                                     use_non_contiguous=False, use_verts=False)
    bpy.ops.mesh.edge_face_add()
    bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode='OBJECT')


def decimate(ob, target):
    before = len(ob.data.polygons)
    if before > target:
        bpy.ops.object.select_all(action='DESELECT')
        ob.select_set(True)
        bpy.context.view_layer.objects.active = ob
        modifier = ob.modifiers.new('decimate', 'DECIMATE')
        modifier.ratio = target / before
        bpy.ops.object.modifier_apply(modifier=modifier.name)
    return before, len(ob.data.polygons)


def paint(ob, base, detail, inside):
    """Two materials: `base` everywhere, `detail` on the faces `inside` says yes to."""
    ob.data.materials.clear()
    ob.data.materials.append(base)
    ob.data.materials.append(detail)
    bm = bmesh.new()
    bm.from_mesh(ob.data)
    hit = 0
    for face in bm.faces:
        if inside(face.calc_center_median(), face.normal):
            face.material_index = 1
            hit += 1
    bm.to_mesh(ob.data)
    bm.free()
    return hit


def material(name, colour, metallic, roughness):
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = (*colour, 1)
    bsdf.inputs['Metallic'].default_value = metallic
    bsdf.inputs['Roughness'].default_value = roughness
    return mat


def export(ob, path):
    bpy.ops.object.select_all(action='DESELECT')
    ob.select_set(True)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.export_scene.gltf(
        filepath=path, export_format='GLB', use_selection=True,
        export_yup=False,  # already in the scene's axes
        export_apply=True, export_materials='EXPORT', export_normals=True,
        export_texcoords=False, export_tangents=False, export_cameras=False, export_lights=False
    )
    return os.path.getsize(path)


def main():
    source = sys.argv[-1]
    if not source.lower().endswith('.stl'):
        sys.exit('usage: blender -b --python tools/import-flying-car.py -- <car.stl>')

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.wm.stl_import(filepath=source)
    body = bpy.context.selected_objects[0]
    body.name = 'body'
    place(body)

    wheels = [cut_wheel(body, name, side, z0) for name, side, z0 in WHEELS]
    for ob in [body] + wheels:
        seal(ob)

    # Paint, while the triangles are still small enough for a region test to mean something.
    # The cabin is picked out by where it is and which way it faces, because an STL says
    # nothing about what any surface is.
    livery = material('paint', LIVERIES[0], 0.05, 0.45)
    glass = material('glass', (0.02, 0.03, 0.05), 0.0, 0.08)
    cabin = paint(body, livery, glass, lambda c, n: (
        c.y > 0.17 and abs(c.x) < 0.78 and -1.05 < c.z < 0.75 and n.y > 0.25
    ))
    print(f'[car] cabin: {cabin} of {len(body.data.polygons)} faces')

    tyre = material('tyre', (0.035, 0.035, 0.04), 0.0, 0.9)
    rim = material('rim', (0.72, 0.74, 0.78), 0.9, 0.28)
    hubs = {}
    for wheel, (name, _, _) in zip(wheels, WHEELS):
        # Centre it on its own axle first: the glb is written that way and `car.ts` puts
        # it back on the car, and the rim is picked out by radius *from that axle*, which
        # is only a meaningful measurement once the wheel is around the origin.
        co = vertices(wheel)
        hub = Vector(((co[:, 0].min() + co[:, 0].max()) / 2, AXLE_Y - RIDE_HEIGHT,
                      (co[:, 2].min() + co[:, 2].max()) / 2))
        wheel.data.transform(Matrix.Translation(-hub))
        wheel.location = (0, 0, 0)
        hubs[name] = (hub.x, hub.y, hub.z)
        paint(wheel, tyre, rim, lambda c, n: math.hypot(c.y, c.z) < 0.31)

    for ob, target in [(body, BODY_TRIS)] + [(w, WHEEL_TRIS) for w in wheels]:
        print(f'[car] {ob.name}: {decimate(ob, target)} triangles')

    total = 0
    for index, colour in enumerate(LIVERIES):
        livery.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (*colour, 1)
        total += export(body, os.path.join(MODELS, f'flying-body-{index}.glb'))
    for wheel, (name, _, _) in zip(wheels, WHEELS):
        total += export(wheel, os.path.join(MODELS, f'flying-wheel-{name}.glb'))

    print(f'[car] {total / 1024 / 1024:.2f} MB written')
    print('[car] hub positions for car.ts:')
    for name, (x, y, z) in hubs.items():
        print(f'      {name}: {{ x: {x:.3f}, y: {y:.3f}, z: {z:.3f} }}')


if __name__ == '__main__':
    main()
