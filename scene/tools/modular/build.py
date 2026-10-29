"""Blender -b -P scene/tools/modular/build.py -- <catalog.json> [--render].

Geometry comes from shared/tracks/modular.ts, also used by the collision exporter.
Scene axes are converted using the same convention as the existing city kit.
"""
import json
import os
import sys

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.abspath(os.path.join(HERE, '../../models/modular/city'))
args = sys.argv[sys.argv.index('--') + 1:]
with open(args[0]) as f:
    catalog = json.load(f)
os.makedirs(OUT, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)


def material(name, color):
    m = bpy.data.materials.new(name)
    m.diffuse_color = (*color, 1)
    m.use_nodes = True
    m.use_backface_culling = True
    bsdf = m.node_tree.nodes.get('Principled BSDF')
    bsdf.inputs['Base Color'].default_value = (*color, 1)
    bsdf.inputs['Roughness'].default_value = 0.9
    return m


materials = {
    'road': material('city_asphalt', (0.115, 0.14, 0.16)),
    'left': material('city_concrete', (0.67, 0.65, 0.55)),
    'tunnel': material('city_tunnel', (0.29, 0.33, 0.35)),
    'paint': material('city_road_paint', (0.91, 0.84, 0.61)),
}
materials['right'] = materials['left']


def make_mesh(name, data, mat=None):
    positions = data['positions']
    verts = [(-positions[i], -positions[i + 2], positions[i + 1]) for i in range(0, len(positions), 3)]
    # Mapping is a reflection, so reverse the winding to preserve outward normals.
    ix = data['indices']
    faces = [(ix[i], ix[i + 2], ix[i + 1]) for i in range(0, len(ix), 3)]
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    mesh.update()
    ob = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(ob)
    if mat:
        mesh.materials.append(mat)
    return ob


manifest = {}
for entry in catalog:
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    name = entry['id'] + '-' + entry['layer']
    make_mesh(name, entry['mesh'], materials[entry['layer']])
    if entry['markings']['positions']:
        make_mesh(name + '_paint', entry['markings'], materials['paint'])
    make_mesh(name + '_collider', entry['mesh'])
    path = os.path.join(OUT, name + '.glb')
    bpy.ops.export_scene.gltf(
        filepath=path, export_format='GLB', export_yup=True, export_apply=True,
        export_cameras=False, export_lights=False, export_animations=False,
    )
    manifest[name] = {
        'triangles': len(entry['mesh']['indices']) // 3,
        'markingTriangles': len(entry['markings']['indices']) // 3,
        'bytes': os.path.getsize(path),
    }
with open(os.path.join(OUT, 'manifest.json'), 'w') as f:
    json.dump(manifest, f, indent=2)
    f.write('\n')
print(f'[modular] {len(manifest)} GLBs, {sum(v["bytes"] for v in manifest.values()) / 1024:.0f} KB')

if '--render' in args:
    for ob in list(bpy.data.objects):
        bpy.data.objects.remove(ob, do_unlink=True)
    for entry in catalog:
        if entry['id'] not in ('straight-16', 'right-45'):
            continue
        if entry['id'] == 'straight-16' and entry['layer'] == 'tunnel':
            continue
        bpy.ops.import_scene.gltf(filepath=os.path.join(OUT, entry['id'] + '-' + entry['layer'] + '.glb'))
        for ob in bpy.context.selected_objects:
            if ob.name.endswith('_collider'):
                ob.hide_render = True
                ob.hide_set(True)
            ob.location.x += 27 if entry['id'] == 'straight-16' else -10
    bpy.ops.object.camera_add(location=(65, 65, 40))
    camera = bpy.context.object
    camera.rotation_euler = (Vector((4, -11, 0)) - camera.location).to_track_quat('-Z', 'Y').to_euler()
    camera.data.type = 'ORTHO'
    camera.data.ortho_scale = 80
    scene = bpy.context.scene
    scene.camera = camera
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.light = 'STUDIO'
    scene.display.shading.color_type = 'MATERIAL'
    scene.display.shading.show_shadows = True
    scene.display.shading.show_cavity = True
    scene.render.resolution_x = 1200
    scene.render.resolution_y = 800
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = 'PNG'
    os.makedirs(os.path.join(HERE, 'renders'), exist_ok=True)
    scene.render.filepath = os.path.join(HERE, 'renders/catalog.png')
    bpy.ops.render.render(write_still=True)
