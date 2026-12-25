extends SceneTree
## Run by Claude Team Create without a window: opens every script and scene, then plays the game for a moment.
## Everything that is wrong ends up in Godot's own output.

var _frames := 0


func _initialize() -> void:
	_open("res://")
	var main: String = ProjectSettings.get_setting("application/run/main_scene", "")
	print("CHECK files done")
	if main != "":
		change_scene_to_file(main)


func _process(_delta: float) -> bool:
	_frames += 1
	if _frames == 180:
		print("CHECK played")
	return _frames >= 180


func _open(folder: String) -> void:
	for f in DirAccess.get_files_at(folder):
		if f.get_extension() in ["gd", "tscn", "tres", "gdshader"]:
			load(folder.path_join(f))
	for d in DirAccess.get_directories_at(folder):
		if not d.begins_with(".") and d != "addons" and not FileAccess.file_exists(folder.path_join(d).path_join(".gdignore")):
			_open(folder.path_join(d))
