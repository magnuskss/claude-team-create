@tool
extends EditorPlugin
## Adds the Team screen and keeps the open editor in step with files changed by teammates.

const Link := preload("res://addons/claude_team/link.gd")
const Panel_ := preload("res://addons/claude_team/panel.gd")

var _link: Link
var _panel: Panel_
var _changed: Dictionary[String, bool] = {}
var _settle: Timer


func _enter_tree() -> void:
	_panel = Panel_.new()
	EditorInterface.get_editor_main_screen().add_child(_panel)
	_make_visible(false)
	_link = Link.new()
	add_child(_link)
	_link.state_changed.connect(_panel.show_state)
	_link.file_changed.connect(_on_file_changed)
	_panel.action_requested.connect(_on_action)
	_panel.open_requested.connect(_open_file)
	_settle = Timer.new()
	_settle.one_shot = true
	_settle.wait_time = 0.3
	_settle.timeout.connect(_refresh_editor)
	add_child(_settle)
	if Link.is_app():
		await get_tree().create_timer(1.0).timeout # the editor first restores its own last screen
		EditorInterface.set_main_screen_editor("Team")


func _exit_tree() -> void:
	if _panel:
		_panel.queue_free()


func _has_main_screen() -> bool:
	return true


func _make_visible(visible: bool) -> void:
	if _panel:
		_panel.visible = visible


func _get_plugin_name() -> String:
	return "Team"


func _get_plugin_icon() -> Texture2D:
	return EditorInterface.get_editor_theme().get_icon(&"MultiplayerSynchronizer", &"EditorIcons")


func _on_action(id: String, text: String) -> void:
	match id:
		"setup":
			_panel.show_note(_link.open_setup())
		"service":
			_panel.show_note(_link.start_service())
		"invite":
			_link.ask("invite", {}, func(r: Dictionary) -> void:
				if r.has("code"):
					DisplayServer.clipboard_set(r["code"])
				_panel.show_note(r.get("error", "Copied. Send it to your friend. Whoever has the code can change your game.")))
		"claude":
			_link.ask("start_claude", {}, func(r: Dictionary) -> void:
				_panel.show_note(r.get("error", "Look for the new window. This moves on when Claude is ready.")))
		"goal":
			_link.ask("user_message", {"text": text}, func(r: Dictionary) -> void:
				_panel.show_note(r.get("error", "Sent to Claude on this PC."))
				if not r.has("error"):
					_panel.clear_input())


func _open_file(path: String) -> void:
	if not FileAccess.file_exists(path):
		return
	if path.get_extension() in ["tscn", "scn"]:
		EditorInterface.open_scene_from_path(path)
	elif ResourceLoader.exists(path):
		EditorInterface.edit_resource(load(path))


func _on_file_changed(path: String, deleted: bool) -> void:
	_changed[path] = deleted
	_settle.start()


func _refresh_editor() -> void:
	var files := EditorInterface.get_resource_filesystem()
	if files.is_scanning() or files.is_importing():
		_settle.start()
		return
	var changed := _changed
	_changed = {}
	var unsaved_scenes := EditorInterface.get_unsaved_scenes()
	var unsaved_scripts := EditorInterface.get_script_editor().get_unsaved_files()
	var blocked := PackedStringArray()
	var scripts := false
	for path: String in changed:
		if changed[path]:
			continue
		if path in unsaved_scenes or path in unsaved_scripts:
			blocked.append(path)
		elif path in EditorInterface.get_open_scenes():
			EditorInterface.reload_scene_from_path(path)
		elif path.get_extension() in ["gd", "gdshader", "cs"]:
			scripts = true
	# Reloading would throw away what this person has not saved, so leave those files to them.
	if scripts and unsaved_scripts.is_empty():
		EditorInterface.get_script_editor().reload_open_files()
	files.scan()
	if blocked:
		_panel.warn_unsaved(blocked)
