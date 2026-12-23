@tool
extends Node
## Connection to this PC's Claude Team daemon: newline-delimited JSON over loopback TCP.

signal state_changed(state: Dictionary)
signal file_changed(path: String, deleted: bool)

const DIR := "res://.claude-team/"
const RETRY_SECONDS := 2.0
const APP := "res://team.mjs" ## only there in the project people download, not in a game

var _tcp: StreamPeerTCP
var _buffer := PackedByteArray()
var _asked := false
var _wait := 0.0
var _live := false
var _calls: Dictionary[int, Callable] = {}
var _next_id := 3
var _started := false


func _process(delta: float) -> void:
	if _tcp == null:
		_wait -= delta
		if _wait <= 0.0:
			_wait = RETRY_SECONDS
			_open()
		return
	_tcp.poll()
	match _tcp.get_status():
		StreamPeerTCP.STATUS_CONNECTING:
			pass
		StreamPeerTCP.STATUS_CONNECTED:
			if not _asked:
				_asked = true
				_tcp.set_no_delay(true)
				var local := _read_json(DIR + "local.json")
				_send({"id": 1, "op": "auth", "args": {"token": local.get("token", "")}})
				_send({"id": 2, "op": "watch"})
			_receive()
		_:
			_drop("The team service stopped. Reconnecting.")


## Asks the service to do something. done(result: Dictionary) gets {"error": text} if it failed.
func ask(op: String, args: Dictionary, done: Callable) -> void:
	if not _live:
		done.call({"error": "The team service is not running."})
		return
	_calls[_next_id] = done
	_send({"id": _next_id, "op": op, "args": args})
	_next_id += 1


## Starts the background service of this project. Returns an error text, or "".
func start_service() -> String:
	var config := _read_json(DIR + "config.json")
	if not (config.has("node") and config.has("main")):
		return "This game is not in a team on this PC yet. Open the project Claude Team Create in Godot and start there."
	var root := ProjectSettings.globalize_path("res://").trim_suffix("/")
	if OS.create_process(config["node"], [config["main"], "daemon", root]) == -1:
		return "Could not start Node.js at %s" % config["node"]
	return ""


static func is_app() -> bool:
	return FileAccess.file_exists(APP)


## Opens the setup window. Returns an error text, or "".
func open_setup() -> String:
	if OS.execute("where", ["node"]) != 0:
		OS.shell_open("https://nodejs.org/en/download")
		return "This needs Node.js, which is free. Install it from the page that opened, then close Godot and open this project again."
	if OS.create_process("node", [ProjectSettings.globalize_path(APP), "app"]) == -1:
		return "Could not start Node.js."
	return "The setup window is opening."


func _open() -> void:
	var local := _read_json(DIR + "local.json")
	if not local.has("port"):
		_not_running()
		return
	_tcp = StreamPeerTCP.new()
	_asked = false
	_buffer.clear()
	if _tcp.connect_to_host("127.0.0.1", int(local["port"])) != OK:
		_tcp = null
		_not_running()


func _drop(why: String) -> void:
	if _tcp:
		_tcp.disconnect_from_host()
	_tcp = null
	if _live:
		_report(why)
	else: # it left its address behind but is not there
		_not_running()
	_live = false
	for done: Callable in _calls.values():
		done.call({"error": why})
	_calls.clear()


## Starts the service by itself once, so opening Godot is enough to be in the team.
func _not_running() -> void:
	if not _started and FileAccess.file_exists(DIR + "config.json"):
		_started = true
		start_service()
	_report("")


func _report(problem: String) -> void:
	if is_app():
		state_changed.emit({"guide": {
			"id": "setup", "title": "Build a game with your friend", "input": "", "steps": [], "button": "Get started",
			"text": "A window opens where you start a team or join your friend's. Your game stays its own project, and gets this Team screen too.",
		}})
		return
	state_changed.emit({"problem": problem})


func _send(message: Dictionary) -> void:
	_tcp.put_data((JSON.stringify(message) + "\n").to_utf8_buffer())


func _receive() -> void:
	var available := _tcp.get_available_bytes()
	if available <= 0:
		return
	var got: Array = _tcp.get_data(available)
	if got[0] != OK:
		_drop("The team service stopped. Reconnecting.")
		return
	_buffer.append_array(got[1])
	var start := 0
	while true:
		var end := _buffer.find(10, start)
		if end == -1:
			break
		var message: Variant = JSON.parse_string(_buffer.slice(start, end).get_string_from_utf8())
		start = end + 1
		if message is Dictionary:
			_handle(message)
		if _tcp == null:
			return
	if start > 0:
		_buffer = _buffer.slice(start)


func _handle(message: Dictionary) -> void:
	var id := int(message.get("id", 0))
	if _calls.has(id):
		var done := _calls[id]
		_calls.erase(id)
		done.call(message.get("result", {"error": message.get("error", "")}))
	elif message.has("error"):
		_drop("The team service refused the connection: %s" % message["error"])
	elif id == 2 or message.get("push", "") == "state":
		var state: Dictionary = message.get("result", message.get("data", {}))
		_live = true
		state_changed.emit(state)
	elif message.get("push", "") == "changed":
		file_changed.emit("res://" + str(message["data"]["path"]), bool(message["data"]["deleted"]))


static func _read_json(path: String) -> Dictionary:
	if not FileAccess.file_exists(path):
		return {}
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(path))
	return parsed if parsed is Dictionary else {}
