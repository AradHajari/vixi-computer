# Run by stage.sh, never by the agent: Blender's preferences, and the empty scene in millimetres that the demo starts from.
import os
from math import radians

import bpy
from mathutils import Euler

preferences = bpy.context.preferences
preferences.view.show_splash = False
preferences.view.show_tooltips = False
preferences.view.ui_scale = 1.1
# Files and renders open inside the main window, and not on top of what the person is doing.
preferences.view.filebrowser_display_type = "SCREEN"
preferences.view.render_display_type = "SCREEN"
preferences.filepaths.use_auto_save_temporary_files = False
preferences.filepaths.save_version = 0

for name in ("Cube", "Light"):
    bpy.data.objects.remove(bpy.data.objects[name])
scene = bpy.context.scene
scene.unit_settings.system = "METRIC"
scene.unit_settings.length_unit = "MILLIMETERS"
scene.unit_settings.scale_length = 0.001
scene.render.resolution_x, scene.render.resolution_y = 1600, 1200

camera = scene.camera
camera.location = (330, -380, 300)
camera.rotation_euler = (radians(60), 0, radians(41))
camera.data.clip_end = 5000
camera.data.lens = 70

# A room for the metal to reflect, one of Blender's own, without its colours. The camera sees a plain backdrop.
rooms = os.path.join(bpy.utils.system_resource("DATAFILES"), "studiolights", "world")
tree = scene.world.node_tree
tree.nodes.clear()
node = lambda kind: tree.nodes.new(f"ShaderNode{kind}")
room, grey, light, backdrop = node("TexEnvironment"), node("HueSaturation"), node("Background"), node("Background")
path, mix, out = node("LightPath"), node("MixShader"), node("OutputWorld")
room.image = bpy.data.images.load(os.path.join(rooms, "interior.exr"))
room.image.pack()
grey.inputs["Saturation"].default_value = 0.15
light.inputs["Strength"].default_value = 1.4
backdrop.inputs["Color"].default_value = (0.12, 0.13, 0.15, 1)
for source, sink in [
    (room.outputs["Color"], grey.inputs["Color"]),
    (grey.outputs["Color"], light.inputs["Color"]),
    (path.outputs["Is Camera Ray"], mix.inputs["Fac"]),
    (light.outputs["Background"], mix.inputs[1]),
    (backdrop.outputs["Background"], mix.inputs[2]),
    (mix.outputs["Shader"], out.inputs["Surface"]),
]:
    tree.links.new(source, sink)

for area in (area for screen in bpy.data.screens for area in screen.areas if area.type == "VIEW_3D"):
    space = area.spaces.active
    space.clip_start, space.clip_end = 1, 10000
    space.overlay.grid_scale = 0.001
    space.region_3d.view_rotation = Euler((radians(60), 0, radians(40))).to_quaternion()
    space.region_3d.view_distance = 420
    space.region_3d.view_location = (0, 0, 15)

bpy.ops.wm.save_userpref()
bpy.ops.wm.save_homefile()
