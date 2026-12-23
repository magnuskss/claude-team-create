@tool
extends PanelContainer
## The Team screen. Shows the daemon's state; holds no state of its own.

signal action_requested(id: String, text: String)
signal open_requested(path: String)

const COLUMNS := {"planned": "Planned", "in_progress": "In progress", "blocked": "Blocked", "completed": "Completed"}
const SIGN := Color("00583a")
const GO := Color("ffc928")
const INK := Color("10243a")
const AGENT_HUES: Array[float] = [0.58, 0.08, 0.36, 0.83, 0.48, 0.95]

var _title: Label
var _text: Label
var _field: LineEdit
var _go: Button
var _action := ""
var _guide := {}
var _note: Label
var _steps: HBoxContainer
var _warning: Label
var _agents: HBoxContainer
var _board: Dictionary[String, VBoxContainer] = {}
var _titles: Dictionary[String, Label] = {}
var _messages: RichTextLabel
var _changes: Tree
var _owned: Tree
var _names: Array[String] = []
var _shown := {}
var _scale := 1.0


func _init() -> void:
	size_flags_vertical = Control.SIZE_EXPAND_FILL
	size_flags_horizontal = Control.SIZE_EXPAND_FILL


func _ready() -> void:
	_scale = EditorInterface.get_editor_scale()
	add_theme_stylebox_override(&"panel", _box(_color(&"dark_color_1"), 12))
	var page := _vbox(10)
	add_child(page)

	page.add_child(_sign())
	_steps = _hbox(8)
	page.add_child(_steps)

	_warning = _label("", &"warning")
	_warning.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_warning.visible = false
	page.add_child(_warning)

	_agents = _hbox(10)
	page.add_child(_agents)

	var split := VSplitContainer.new()
	split.size_flags_vertical = Control.SIZE_EXPAND_FILL
	page.add_child(split)

	var board := _hbox(10)
	board.size_flags_vertical = Control.SIZE_EXPAND_FILL
	board.size_flags_stretch_ratio = 1.1
	split.add_child(board)
	for status: String in COLUMNS:
		board.add_child(_column(status))

	var lower := _hbox(10)
	lower.size_flags_vertical = Control.SIZE_EXPAND_FILL
	split.add_child(lower)
	_messages = RichTextLabel.new()
	_messages.scroll_following = true
	_messages.selection_enabled = true
	_messages.focus_mode = Control.FOCUS_ALL
	lower.add_child(_section("Messages", _messages, 1.2))
	_changes = _tree(["File", "By", "When"], [5, 4, 4])
	lower.add_child(_section("Recent changes", _changes, 1.0))
	_owned = _tree(["File", "Owner", "Why"], [4, 3, 5])
	lower.add_child(_section("Ownership and conflicts", _owned, 1.0))

	var clock := Timer.new() # keeps "2 min ago" honest
	clock.wait_time = 15.0
	clock.autostart = true
	clock.timeout.connect(func() -> void: _fill_changes(_shown.get("changes", [])))
	add_child(clock)


func show_state(state: Dictionary) -> void:
	_show_guide(state.get("guide", {
		"id": "service", "title": "Start the team on this PC", "text": str(state.get("problem", "")),
		"button": "Start the team", "input": "", "steps": [],
	}))
	if not state.has("agents"):
		return
	_names.assign(state["agents"].map(func(a: Dictionary) -> String: return a["name"]))
	_names.sort()
	# Rebuild only what changed, so scrolling and selections survive updates.
	if _differs(state, "agents"):
		_fill_agents(state["agents"])
	if _differs(state, "tasks"):
		_fill_tasks(state["tasks"])
	if _differs(state, "messages"):
		_fill_messages(state["messages"])
	if _differs(state, "changes"):
		_fill_changes(state["changes"])
	if _differs(state, "claims") or _differs(state, "conflicts"):
		_fill_owned(state["claims"], state["conflicts"])
	_shown = state


func show_note(text: String) -> void:
	_note.text = text
	_note.visible = text != ""


func clear_input() -> void:
	_field.clear()


func warn_unsaved(paths: PackedStringArray) -> void:
	_warning.text = "A teammate changed %s while you have unsaved changes to it. Reload the file before saving, or your save replaces their work." % ", ".join(paths)
	_warning.visible = true
	EditorInterface.get_editor_toaster().push_toast(_warning.text, EditorToaster.SEVERITY_WARNING)


func _differs(state: Dictionary, key: String) -> bool:
	return state[key] != _shown.get(key)


func _fill_agents(agents: Array) -> void:
	_clear(_agents)
	for agent: Dictionary in agents:
		var tint := _agent_color(agent["name"])
		var card := PanelContainer.new()
		card.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		card.add_theme_stylebox_override(&"panel", _box(_color(&"base_color"), 10))
		var rows := _vbox(4)
		card.add_child(rows)
		var head := _hbox(8)
		rows.add_child(head)
		var working: bool = agent["state"] == "working"
		var state_text: String = {"working": "Working", "idle": "Idle"}.get(agent["state"], "No Claude session")
		var title := _label(agent["name"] + (" (this PC)" if agent.get("me", false) else ""), &"bold")
		title.add_theme_color_override(&"font_color", tint)
		title.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		head.add_child(title)
		var badge := _label(state_text if agent.get("online", false) else "Offline", &"" if working else &"dim")
		if working:
			badge.add_theme_color_override(&"font_color", _color(&"success_color"))
		head.add_child(badge)
		var tasks: Array = agent["tasks"]
		var doing: String = agent.get("activity", "")
		if doing == "" and tasks.is_empty():
			doing = "Thinking" if working else "Nothing in progress"
		for line: String in ([doing] if doing != "" else []) + tasks.filter(func(t: String) -> bool: return t != doing):
			var row := _label(line, &"")
			row.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
			row.tooltip_text = line
			row.mouse_filter = Control.MOUSE_FILTER_PASS
			rows.add_child(row)
		_agents.add_child(card)


func _fill_tasks(tasks: Array) -> void:
	var counts := {}
	for status: String in COLUMNS:
		_clear(_board[status])
		counts[status] = 0
	var sorted := tasks.duplicate()
	sorted.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["at"] > b["at"])
	for task: Dictionary in sorted:
		var status: String = task["status"]
		counts[status] += 1
		if counts[status] <= 30:
			_board[status].add_child(_task_card(task))
	if tasks.is_empty():
		_board["planned"].add_child(_label("Tasks appear here", &"dim"))
	for status: String in COLUMNS:
		_titles[status].text = "%s  %d" % [COLUMNS[status], counts[status]]


func _task_card(task: Dictionary) -> Control:
	var card := PanelContainer.new()
	card.add_theme_stylebox_override(&"panel", _box(_color(&"base_color"), 8))
	var rows := _vbox(2)
	card.add_child(rows)
	var title := _label("#%d %s" % [task["id"], task["title"]], &"")
	title.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	rows.add_child(title)
	var who := _label(str(task["assignee"]) if task["assignee"] else "Unassigned", &"dim")
	if task["assignee"]:
		who.add_theme_color_override(&"font_color", _agent_color(task["assignee"]))
	rows.add_child(who)
	var extra: String = task["note"] if task["status"] != "completed" else task["summary"]
	if task["verdict"]:
		extra = "%s. %s" % [str(task["verdict"]).capitalize(), extra]
	if extra != "":
		var note := _label(extra, &"dim")
		note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		note.max_lines_visible = 3
		note.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
		rows.add_child(note)
	card.tooltip_text = "%s\n%s" % [task["description"], "\n".join(task["files"])]
	return card


func _fill_messages(messages: Array) -> void:
	_messages.clear()
	for m: Dictionary in messages:
		_messages.push_color(_agent_color(m["from"]))
		_messages.push_bold()
		_messages.add_text(m["from"])
		_messages.pop()
		_messages.pop()
		_messages.push_color(_color(&"font_disabled_color"))
		_messages.add_text("  to %s  %s\n" % [m["to"], _clock(m["at"])])
		_messages.pop()
		# add_text never interprets BBCode, so message content cannot restyle the panel.
		_messages.add_text(str(m["text"]) + "\n\n")
	if messages.is_empty():
		_messages.add_text("The two Claudes talk to each other here.")


func _fill_changes(changes: Array) -> void:
	_changes.clear()
	var root := _changes.create_item()
	for c: Dictionary in changes:
		var item := _changes.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, c["by"])
		item.set_custom_color(1, _agent_color(c["by"]))
		item.set_text(2, _ago(c["at"]) if c["how"] == "edit" else "%s, %s" % [_ago(c["at"]), c["how"]])


func _fill_owned(claims: Array, conflicts: Array) -> void:
	_owned.clear()
	var root := _owned.create_item()
	for c: Dictionary in conflicts:
		var item := _owned.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, "Conflict")
		item.set_text(2, "%s combines both" % c["by"])
		item.set_tooltip_text(2, "%s's edit overlapped %s's. %s was asked to combine them." % [c["by"], c["other"], c["by"]])
		for i in 3:
			item.set_custom_color(i, _color(&"error_color"))
	for c: Dictionary in claims:
		var item := _owned.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, c["by"])
		item.set_custom_color(1, _agent_color(c["by"]))
		item.set_text(2, c["reason"])
		item.set_tooltip_text(2, c["reason"])


# ---- the sign: the one thing to do now ----

func _sign() -> Control:
	var box := PanelContainer.new()
	var style := _box(SIGN, 20)
	style.set_corner_radius_all(int(10 * _scale))
	style.set_border_width_all(int(3 * _scale))
	style.border_color = Color.WHITE
	box.add_theme_stylebox_override(&"panel", style)
	var row := _hbox(24)
	box.add_child(row)
	var words := _vbox(4)
	words.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	words.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	row.add_child(words)
	_title = _label("Looking for your team", &"bold")
	_title.add_theme_font_size_override(&"font_size", int(26 * _scale))
	_title.add_theme_color_override(&"font_color", Color.WHITE)
	_title.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	words.add_child(_title)
	_text = _label("", &"")
	_text.add_theme_color_override(&"font_color", Color("cdeadd"))
	_text.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	words.add_child(_text)
	_field = LineEdit.new()
	_field.visible = false
	_field.text_submitted.connect(func(_t: String) -> void: _press())
	words.add_child(_field)
	_note = _label("", &"bold")
	_note.add_theme_color_override(&"font_color", GO)
	_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_note.visible = false
	words.add_child(_note)
	_go = Button.new()
	_go.visible = false
	_go.custom_minimum_size = Vector2(220, 64) * _scale
	_go.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_go.add_theme_font_override(&"font", _theme_font(&"bold"))
	_go.add_theme_font_size_override(&"font_size", int(20 * _scale))
	for state: StringName in [&"normal", &"hover", &"pressed", &"hover_pressed"]:
		_go.add_theme_stylebox_override(state, _box(GO.lightened(0.25) if state == &"hover" else GO, 14))
	for color: StringName in [&"font_color", &"font_hover_color", &"font_pressed_color", &"font_focus_color", &"font_hover_pressed_color"]:
		_go.add_theme_color_override(color, INK)
	_go.pressed.connect(_press)
	row.add_child(_go)
	return box


func _press() -> void:
	action_requested.emit(_action, _field.text)


func _show_guide(guide: Dictionary) -> void:
	if guide == _guide:
		return
	if guide["id"] != _guide.get("id", ""):
		show_note("")
	_guide = guide
	_action = guide["id"]
	_title.text = guide["title"]
	_text.text = guide["text"]
	_text.visible = guide["text"] != ""
	_go.text = guide["button"]
	_go.visible = guide["button"] != ""
	_field.placeholder_text = guide["input"]
	_field.visible = guide["input"] != ""
	_clear(_steps)
	var steps: Array = guide["steps"]
	_steps.visible = steps.any(func(s: Dictionary) -> bool: return not s["done"])
	var now := true
	for i in steps.size():
		var done: bool = steps[i]["done"]
		var current := now and not done
		now = now and done
		var chip := PanelContainer.new()
		chip.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		chip.add_theme_stylebox_override(&"panel", _box(GO if current else _color(&"base_color"), 8))
		var label := _label("%s  %s" % ["\u2713" if done else str(i + 1), steps[i]["label"]], &"bold")
		if current:
			label.add_theme_color_override(&"font_color", INK)
		elif done:
			label.add_theme_color_override(&"font_color", _color(&"success_color"))
		chip.add_child(label)
		_steps.add_child(chip)


# ---- building blocks ----

func _column(status: String) -> Control:
	_board[status] = _vbox(6)
	_board[status].size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var scroll := ScrollContainer.new()
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	scroll.add_child(_board[status])
	var box := _section(COLUMNS[status], scroll, 1.0)
	_titles[status] = box.get_child(0).get_child(0)
	return box


func _section(title: String, content: Control, ratio: float) -> PanelContainer:
	var box := PanelContainer.new()
	box.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	box.size_flags_stretch_ratio = ratio
	box.custom_minimum_size = Vector2(0, 120) * _scale
	box.add_theme_stylebox_override(&"panel", _box(_color(&"dark_color_2"), 8))
	var rows := _vbox(6)
	box.add_child(rows)
	rows.add_child(_label(title, &"bold"))
	content.size_flags_vertical = Control.SIZE_EXPAND_FILL
	rows.add_child(content)
	return box


func _tree(columns: Array[String], ratios: Array[int]) -> Tree:
	var tree := Tree.new()
	tree.columns = columns.size()
	tree.hide_root = true
	tree.column_titles_visible = true
	tree.select_mode = Tree.SELECT_ROW
	for i in columns.size():
		tree.set_column_title(i, columns[i])
		tree.set_column_title_alignment(i, HORIZONTAL_ALIGNMENT_LEFT)
		tree.set_column_clip_content(i, true)
		tree.set_column_expand_ratio(i, ratios[i])
	tree.item_activated.connect(func() -> void: open_requested.emit(tree.get_selected().get_metadata(0)))
	return tree


func _file_cell(item: TreeItem, path: String) -> void:
	item.set_text(0, path.get_file())
	item.set_tooltip_text(0, path + "\nDouble-click to open")
	item.set_metadata(0, "res://" + path)


func _label(text: String, style: StringName) -> Label:
	var label := Label.new()
	label.text = text
	match style:
		&"bold":
			label.add_theme_font_override(&"font", _theme_font(&"bold"))
		&"dim":
			label.add_theme_color_override(&"font_color", _color(&"font_disabled_color"))
		&"warning":
			label.add_theme_color_override(&"font_color", _color(&"warning_color"))
	return label


func _vbox(gap: int) -> VBoxContainer:
	var box := VBoxContainer.new()
	box.add_theme_constant_override(&"separation", int(gap * _scale))
	return box


func _hbox(gap: int) -> HBoxContainer:
	var box := HBoxContainer.new()
	box.add_theme_constant_override(&"separation", int(gap * _scale))
	return box


func _box(color: Color, margin: int) -> StyleBoxFlat:
	var box := StyleBoxFlat.new()
	box.bg_color = color
	box.set_corner_radius_all(int(4 * _scale))
	box.set_content_margin_all(margin * _scale)
	return box


func _theme_font(font: StringName) -> Font:
	return EditorInterface.get_editor_theme().get_font(font, &"EditorFonts")


func _color(color: StringName) -> Color:
	return EditorInterface.get_editor_theme().get_color(color, &"Editor")


func _agent_color(agent: String) -> Color:
	var i := _names.find(agent)
	if i == -1:
		return _color(&"font_color")
	var dark := _color(&"base_color").get_luminance() < 0.5
	return Color.from_hsv(AGENT_HUES[i % AGENT_HUES.size()], 0.5 if dark else 0.8, 0.95 if dark else 0.55)


static func _clear(box: Container) -> void:
	for child in box.get_children():
		box.remove_child(child)
		child.queue_free()


static func _clock(at: float) -> String:
	var bias: int = Time.get_time_zone_from_system()["bias"]
	return Time.get_time_string_from_unix_time(int(at / 1000.0) + bias * 60).left(5)


static func _ago(at: float) -> String:
	var seconds := int(Time.get_unix_time_from_system() - at / 1000.0)
	if seconds < 60:
		return "now"
	if seconds < 3600:
		return "%d min ago" % (seconds / 60)
	return "%d h ago" % (seconds / 3600)
