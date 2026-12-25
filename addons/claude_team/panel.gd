@tool
extends PanelContainer
## The Team screen. Shows the daemon's state; holds no state of its own.

signal action_requested(id: String, text: String)
signal open_requested(path: String)

const ORDER: Array[String] = ["in_progress", "blocked", "planned", "completed"]
const City := preload("res://addons/claude_team/city.gd")
const Face := preload("res://addons/claude_team/face.gd")
const ART := "res://addons/claude_team/art/"
const DEEP := Color("0a0c20")
const STREET := Color("10122e")
const WALL := Color("20244c")
const RIM := Color("3c4280")
const LINE := Color("6b74c0")
const CREAM := Color("f8ead8")
const DUSK := Color("b9b3d9")
const SUN := Color("ffcf4a")
const MINT := Color("8fe0b0")
const CORAL := Color("ff8a7d")
const AGENTS: Array[Color] = [Color("74c7ff"), Color("ff9d62"), Color("8fe0b0"), Color("f3a0c8")]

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
var _work: HSplitContainer
var _columns: HBoxContainer
var _board: Dictionary[String, VBoxContainer] = {}
var _tabs: TabContainer
var _messages: RichTextLabel
var _changes: Tree
var _owned: Tree
var _names: Array[String] = []
var _me := ""
var _pixel: FontFile
var _shown := {}
var _progress: HBoxContainer
var _score: Label
var _score_row: HBoxContainer
var _friend: Variant
var _known: Dictionary[String, bool] = {}
var _scale := 1.0


func _init() -> void:
	size_flags_vertical = Control.SIZE_EXPAND_FILL
	size_flags_horizontal = Control.SIZE_EXPAND_FILL


func _ready() -> void:
	_scale = EditorInterface.get_editor_scale()
	_pixel = _load_font()
	theme = _night_theme()
	add_theme_stylebox_override(&"panel", _box(STREET, 12))
	var page := _vbox(10)
	add_child(page)

	page.add_child(_sign())
	_steps = _hbox(12)
	page.add_child(_steps)
	_score_row = _hbox(14)
	_score_row.visible = false
	page.add_child(_score_row)
	_score = _label("", &"bold")
	_score.add_theme_color_override(&"font_color", MINT)
	_score_row.add_child(_score)
	_progress = _hbox(3) # one block for each step, in the colour of whoever does it
	_progress.custom_minimum_size = Vector2(0, 16) * _scale
	_progress.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_progress.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_score_row.add_child(_progress)

	_warning = _label("", &"warning")
	_warning.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_warning.visible = false
	page.add_child(_warning)

	_agents = _hbox(10)
	page.add_child(_agents)

	var split := HSplitContainer.new()
	split.size_flags_vertical = Control.SIZE_EXPAND_FILL
	page.add_child(split)
	_work = split
	_work.visible = false

	_columns = _hbox(10)
	_columns.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	split.add_child(_columns)

	_tabs = TabContainer.new()
	_tabs.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	_tabs.custom_minimum_size = Vector2(0, 120) * _scale
	split.add_child(_tabs)
	_messages = RichTextLabel.new()
	_messages.scroll_following = true
	_messages.selection_enabled = true
	_messages.focus_mode = Control.FOCUS_ALL
	_tab("What happened", _messages)
	_changes = _tree(["File", "By", "When"], [5, 4, 4])
	_tab("Changed files", _changes)
	_owned = _tree(["File", "Owner", "Why"], [4, 3, 5])
	_tab("Who works on what", _owned)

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
	_work.visible = state.has("agents") or not _shown.is_empty()
	if not state.has("agents"):
		return
	_names.assign(state["agents"].map(func(a: Dictionary) -> String: return a["name"]))
	_names.sort()
	_me = state["me"]
	# Rebuild only what changed, so scrolling and selections survive updates.
	if _differs(state, "agents") or state["guide"].get("friend") != _friend:
		_friend = state["guide"].get("friend")
		_fill_agents(state["agents"])
	if _differs(state, "tasks") or _board.keys() != _names:
		_fill_tasks(state["tasks"], state["round"])
	if _differs(state, "messages") or _differs(state, "live"):
		_fill_happened(state["messages"], state["live"])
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
		card.add_theme_stylebox_override(&"panel", _frame(WALL, tint if agent.get("online", false) else RIM, 12))
		var across := _hbox(16)
		card.add_child(across)
		var face := Face.new()
		face.tint = tint
		face.state = agent["state"] if agent.get("online", false) else "offline"
		face.custom_minimum_size = Vector2(80, 64) * _scale
		across.add_child(face)
		var rows := _vbox(4)
		rows.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		across.add_child(rows)
		var head := _hbox(8)
		rows.add_child(head)
		var working: bool = agent["state"] == "working"
		var state_text: String = "Asleep" if agent.get("deaf", false) else {"working": "Working", "idle": "Idle"}.get(agent["state"], "Claude is off")
		var title := _label(_who(agent["name"]), &"bold")
		title.add_theme_color_override(&"font_color", tint)
		title.size_flags_horizontal = Control.SIZE_EXPAND_FILL
		head.add_child(title)
		var badge := _label(state_text if agent.get("online", false) else "Not here", &"" if working else &"dim")
		if working:
			badge.add_theme_color_override(&"font_color", MINT)
		head.add_child(badge)
		# What this person asked for, what their Claude does now, and what it said last.
		if agent["asked"] != "":
			rows.add_child(_line("%s: %s" % ["You" if agent["me"] else "Friend", agent["asked"]], CREAM, 2))
		if working:
			rows.add_child(_line(agent["activity"] if agent["activity"] != "" else "Thinking", SUN, 1))
		elif agent["tasks"].is_empty():
			rows.add_child(_line("Nothing in progress", DUSK, 1))
		if agent["says"] != "":
			rows.add_child(_line(agent["says"], DUSK, 2))
		_agents.add_child(card)
	if _friend != null:
		_agents.add_child(_friend_card(_friend))


## The friend's place while they are not there. Building goes on without them.
func _friend_card(friend: Dictionary) -> Control:
	var card := PanelContainer.new()
	card.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	card.add_theme_stylebox_override(&"panel", _frame(DEEP, RIM, 12))
	var rows := _vbox(6)
	card.add_child(rows)
	rows.add_child(_label(friend["title"], &"bold"))
	rows.add_child(_line(friend["text"], DUSK, 3))
	if friend["button"] != "":
		var copy := Button.new()
		copy.text = friend["button"]
		copy.size_flags_horizontal = Control.SIZE_SHRINK_BEGIN
		copy.pressed.connect(func() -> void: action_requested.emit("invite", ""))
		rows.add_child(copy)
	return card


func _line(text: String, color: Color, lines: int) -> Label:
	var row := _label(text, &"")
	row.add_theme_color_override(&"font_color", color)
	row.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	row.max_lines_visible = lines
	row.text_overrun_behavior = TextServer.OVERRUN_TRIM_ELLIPSIS
	row.tooltip_text = text
	row.mouse_filter = Control.MOUSE_FILTER_PASS
	return row


func _fill_progress(tasks: Array, current: Array) -> void:
	_clear(_progress)
	var done := 0
	var total := 0
	for task: Dictionary in tasks:
		if task["id"] not in current:
			continue
		var steps: Array = task.get("steps", [])
		for step: Dictionary in steps if not steps.is_empty() else [{"text": task["title"], "done": task["status"] == "completed"}]:
			var tint := _agent_color(task["assignee"] if task["assignee"] else "")
			var block := Panel.new()
			block.size_flags_horizontal = Control.SIZE_EXPAND_FILL
			block.add_theme_stylebox_override(&"panel", _frame(tint if step["done"] else DEEP, tint if step["done"] else tint.darkened(0.45), 0))
			block.tooltip_text = step["text"]
			_progress.add_child(block)
			total += 1
			done += int(step["done"])
	_score.text = "%d of %d steps done" % [done, total]


func _fill_tasks(tasks: Array, current: Array) -> void:
	if _board.keys() != _names:
		_clear(_columns)
		_board.clear()
		for agent: String in _names:
			_columns.add_child(_column(agent))
	for agent: String in _board:
		_clear(_board[agent])
	# What is going on first, then what comes next, then what is done, newest first.
	var sorted := tasks.duplicate()
	sorted.sort_custom(func(a: Dictionary, b: Dictionary) -> bool:
		var x := ORDER.find(a["status"])
		var y := ORDER.find(b["status"])
		return x < y if x != y else a["id"] > b["id"] if a["status"] == "completed" else a["id"] < b["id"])
	for task: Dictionary in sorted:
		var column := _board[task["assignee"] if task["assignee"] else _me]
		if column.get_child_count() < 40:
			var card := _task_card(task)
			column.add_child(card)
			# A task that is new here, or just changed its state, lights up.
			var key := "%d %s" % [task["id"], task["status"]]
			if not _known.has(key) and not _shown.is_empty():
				card.modulate.a = 0.0
				var drop := card.create_tween()
				drop.tween_property(card, ^"modulate", Color(2, 2, 2, 1), 0.12)
				drop.tween_property(card, ^"modulate", Color.WHITE, 0.35)
			_known[key] = true
	for agent: String in _board:
		if _board[agent].get_child_count() == 0:
			_board[agent].add_child(_label("Tasks and their steps appear here", &"dim"))
	_score_row.visible = not tasks.is_empty() and not _steps.visible
	_fill_progress(tasks, current)


func _task_card(task: Dictionary) -> Control:
	var card := PanelContainer.new()
	var box := _frame(WALL, RIM, 8)
	box.border_width_left = int(5 * _scale)
	if task["assignee"]:
		box.border_color = _agent_color(task["assignee"])
		box.set_border_width_all(0)
		box.border_width_left = int(5 * _scale)
	card.add_theme_stylebox_override(&"panel", box)
	var rows := _vbox(2)
	card.add_child(rows)
	var head := _hbox(8)
	rows.add_child(head)
	var title := _label(task["title"], &"")
	title.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	title.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	head.add_child(title)
	var all: Array = task.get("steps", [])
	var word: String = {"planned": "Next" if task["assignee"] else "Free to take", "in_progress": "Now", "blocked": "Stuck", "completed": "Done"}[task["status"]]
	if task["status"] == "in_progress" and not all.is_empty():
		word = "%d/%d" % [all.filter(func(s: Dictionary) -> bool: return s["done"]).size(), all.size()]
	var badge := _label(word, &"")
	badge.add_theme_color_override(&"font_color", {"in_progress": SUN, "blocked": CORAL, "completed": MINT}.get(task["status"], DUSK))
	badge.size_flags_vertical = Control.SIZE_SHRINK_BEGIN
	head.add_child(badge)
	if task["status"] != "completed":
		var now: bool = task["status"] == "in_progress"
		for step: Dictionary in all:
			var row := _label(("\u2713 " if step["done"] else "\u25b8 " if now else "\u25ab ") + str(step["text"]), &"dim")
			row.add_theme_color_override(&"font_color", MINT if step["done"] else SUN if now else DUSK)
			row.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
			rows.add_child(row)
			now = now and step["done"]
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


## Everything both people and both Claudes said and did, oldest first.
func _fill_happened(messages: Array, live: Array) -> void:
	var rows := live.duplicate()
	for m: Dictionary in messages:
		var text := str(m["text"])
		if m["kind"] == "idea":
			text = text.substr(text.find(" wrote: ") + 8)
			# Already in the live rows, unless that PC has an older version.
			if live.any(func(r: Dictionary) -> bool: return r["kind"] == "user" and r["by"] == m["from"] and r["text"] == text.left(1000)):
				continue
			rows.append({"at": m["at"], "by": m["from"], "kind": "user", "text": text})
			continue
		for agent: String in _names:
			text = text.replace(agent, _who(agent))
		rows.append({"at": m["at"], "by": m["from"], "kind": "tells", "text": text})
	rows.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["at"] < b["at"])
	_messages.clear()
	for row: Dictionary in rows.slice(-120):
		_messages.push_color(DUSK)
		_messages.add_text("%s  " % _clock(row["at"]))
		_messages.pop()
		_messages.push_color(_agent_color(row["by"]))
		_messages.push_bold()
		_messages.add_text(("You" if row["by"] == _me else "Friend") if row["kind"] == "user" else _who(row["by"]))
		_messages.pop()
		_messages.pop()
		_messages.push_color(DUSK if row["kind"] in ["does", "thinks"] else CREAM)
		# add_text never interprets BBCode, so message content cannot restyle the panel.
		_messages.add_text("  %s\n" % row["text"])
		_messages.pop()
	if rows.is_empty():
		_messages.add_text("Everything you, your friend and both Claudes say and do shows up here.")


func _fill_changes(changes: Array) -> void:
	_changes.clear()
	var root := _changes.create_item()
	for c: Dictionary in changes:
		var item := _changes.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, _who(c["by"], true))
		item.set_custom_color(1, _agent_color(c["by"]))
		item.set_text(2, _ago(c["at"]) if c["how"] == "edit" else "%s, %s" % [_ago(c["at"]), c["how"]])


func _fill_owned(claims: Array, conflicts: Array) -> void:
	_tabs.set_tab_title(2, "Who works on what" if conflicts.is_empty() else "Conflicts %d" % conflicts.size())
	_owned.clear()
	var root := _owned.create_item()
	for c: Dictionary in conflicts:
		var item := _owned.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, "Conflict")
		item.set_text(2, "%s combines both" % _who(c["by"]))
		item.set_tooltip_text(2, "%s's edit overlapped %s's. %s was asked to combine them." % [_who(c["by"]), _who(c["other"]), _who(c["by"])])
		for i in 3:
			item.set_custom_color(i, CORAL)
	for c: Dictionary in claims:
		var item := _owned.create_item(root)
		_file_cell(item, c["path"])
		item.set_text(1, _who(c["by"], true))
		item.set_custom_color(1, _agent_color(c["by"]))
		item.set_text(2, c["reason"])
		item.set_tooltip_text(2, c["reason"])


# ---- the sign: the one thing to do now ----

func _sign() -> Control:
	var box := PanelContainer.new()
	box.clip_contents = true
	box.custom_minimum_size = Vector2(0, 200) * _scale
	box.add_theme_stylebox_override(&"panel", _frame(DEEP, LINE, 0))
	box.add_child(City.new())
	var edge := MarginContainer.new()
	for side: StringName in [&"margin_left", &"margin_top", &"margin_right", &"margin_bottom"]:
		edge.add_theme_constant_override(side, int(18 * _scale))
	box.add_child(edge)
	var row := _hbox(24)
	edge.add_child(row)
	var plate := PanelContainer.new() # keeps the words readable in front of the city
	plate.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	plate.size_flags_stretch_ratio = 2.0
	plate.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	plate.add_theme_stylebox_override(&"panel", _frame(STREET, LINE, 18))
	row.add_child(plate)
	var words := _vbox(8)
	words.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	plate.add_child(words)
	_title = _label("Looking for your team", &"bold")
	_title.add_theme_font_size_override(&"font_size", _px(30))
	_title.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	words.add_child(_title)
	_text = _label("", &"")
	_text.add_theme_color_override(&"font_color", DUSK)
	_text.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	words.add_child(_text)
	_field = LineEdit.new()
	_field.visible = false
	_field.text_submitted.connect(func(_t: String) -> void: _press())
	words.add_child(_field)
	_note = _label("", &"bold")
	_note.add_theme_color_override(&"font_color", MINT)
	_note.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_note.visible = false
	words.add_child(_note)
	_go = Button.new()
	_go.visible = false
	_go.custom_minimum_size = Vector2(240, 74) * _scale
	_go.size_flags_horizontal = Control.SIZE_EXPAND | Control.SIZE_SHRINK_END
	_go.size_flags_vertical = Control.SIZE_SHRINK_CENTER
	_go.add_theme_font_override(&"font", _pixel)
	_go.add_theme_font_size_override(&"font_size", _px(20))
	for state: StringName in [&"normal", &"hover", &"pressed", &"hover_pressed"]:
		var face := _frame(SUN.lightened(0.35) if state == &"hover" else SUN, Color("c9742a"), 14)
		face.set_border_width_all(0)
		face.border_width_bottom = int((3 if state == &"pressed" else 8) * _scale)
		face.content_margin_top = (18 if state == &"pressed" else 12) * _scale
		face.content_margin_bottom = (14 if state == &"pressed" else 20) * _scale
		_go.add_theme_stylebox_override(state, face)
	for color: StringName in [&"font_color", &"font_hover_color", &"font_pressed_color", &"font_focus_color", &"font_hover_pressed_color"]:
		_go.add_theme_color_override(color, DEEP)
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
	if guide["title"] != _guide.get("title", ""): # spell the new step out, as games do
		_title.visible_ratio = 0.0
		_text.visible_ratio = 0.0
		var speak := create_tween()
		speak.tween_property(_title, ^"visible_ratio", 1.0, 0.35)
		speak.tween_property(_text, ^"visible_ratio", 1.0, 0.45)
		_go.pivot_offset = _go.custom_minimum_size / 2.0
		_go.scale = Vector2.ONE * 0.8
		_go.create_tween().tween_property(_go, ^"scale", Vector2.ONE, 0.45).set_trans(Tween.TRANS_BACK).set_ease(Tween.EASE_OUT)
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
		var color := SUN if current else MINT if done else RIM
		var stop := _label("\u2713" if done else str(i + 1), &"bold")
		stop.custom_minimum_size = Vector2(34, 34) * _scale
		stop.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
		stop.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
		stop.add_theme_stylebox_override(&"normal", _frame(color, color, 0))
		stop.add_theme_color_override(&"font_color", DEEP if done or current else CREAM)
		_steps.add_child(stop)
		var label := _label(steps[i]["label"], &"bold")
		label.add_theme_color_override(&"font_color", DUSK if color == RIM else color)
		_steps.add_child(label)
		if i < steps.size() - 1:
			var road := ColorRect.new()
			road.color = color if done else RIM
			road.custom_minimum_size = Vector2(48, 3) * _scale
			road.size_flags_vertical = Control.SIZE_SHRINK_CENTER
			_steps.add_child(road)
	if _steps.visible:
		_score_row.visible = false
	elif _shown.get("tasks", []) != []:
		_score_row.visible = true


# ---- building blocks ----

## The tasks of one agent, each with its checklist.
func _column(agent: String) -> Control:
	_board[agent] = _vbox(6)
	_board[agent].size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var scroll := ScrollContainer.new()
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	scroll.add_child(_board[agent])
	var box := PanelContainer.new()
	box.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	box.custom_minimum_size = Vector2(180, 120) * _scale
	box.add_theme_stylebox_override(&"panel", _frame(DEEP, RIM, 10))
	box.add_child(scroll)
	return box


func _tab(title: String, content: Control) -> void:
	_tabs.add_child(content)
	_tabs.set_tab_title(_tabs.get_tab_count() - 1, title)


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
			label.add_theme_font_override(&"font", _pixel)
			label.add_theme_font_size_override(&"font_size", _px(20))
		&"dim":
			label.add_theme_color_override(&"font_color", DUSK)
		&"warning":
			label.add_theme_color_override(&"font_color", SUN)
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
	box.set_content_margin_all(margin * _scale)
	return box


## A box with an outline and stepped corners, like the windows of an old game.
func _frame(color: Color, line: Color, margin: int) -> StyleBoxFlat:
	var box := _box(color, margin)
	box.border_color = line
	box.set_border_width_all(int(2 * _scale))
	box.set_corner_radius_all(int(5 * _scale))
	box.corner_detail = 1
	box.anti_aliasing = false
	return box


## The Team screen brings its own night colours, whatever editor theme is in use.
func _night_theme() -> Theme:
	var night := Theme.new()
	night.set_color(&"font_color", &"Label", CREAM)
	night.set_color(&"default_color", &"RichTextLabel", CREAM)
	night.set_font(&"bold_font", &"RichTextLabel", EditorInterface.get_editor_theme().get_font(&"bold", &"EditorFonts"))
	for state: StringName in [&"normal", &"focus"]:
		night.set_stylebox(state, &"RichTextLabel", StyleBoxEmpty.new())
	night.set_color(&"font_color", &"Tree", CREAM)
	night.set_color(&"title_button_color", &"Tree", DUSK)
	night.set_stylebox(&"panel", &"Tree", StyleBoxEmpty.new())
	for state: StringName in [&"title_button_normal", &"title_button_hover", &"title_button_pressed"]:
		night.set_stylebox(state, &"Tree", _box(DEEP, 4))
	for state: StringName in [&"selected", &"selected_focus", &"hovered", &"hovered_selected", &"hovered_selected_focus"]:
		night.set_stylebox(state, &"Tree", _box(WALL, 0))
	for state: StringName in [&"font_selected_color", &"font_hovered_color", &"font_hovered_selected_color"]:
		night.set_color(state, &"Tree", CREAM)
	night.set_color(&"font_color", &"LineEdit", CREAM)
	night.set_color(&"font_placeholder_color", &"LineEdit", DUSK)
	night.set_color(&"caret_color", &"LineEdit", SUN)
	night.set_stylebox(&"normal", &"LineEdit", _frame(DEEP, RIM, 10))
	night.set_stylebox(&"panel", &"TabContainer", _frame(DEEP, RIM, 10))
	night.set_stylebox(&"tab_selected", &"TabContainer", _frame(WALL, RIM, 8))
	for state: StringName in [&"tab_unselected", &"tab_hovered"]:
		night.set_stylebox(state, &"TabContainer", _box(STREET, 8))
	night.set_stylebox(&"tabbar_background", &"TabContainer", StyleBoxEmpty.new())
	night.set_color(&"font_selected_color", &"TabContainer", SUN)
	night.set_color(&"font_unselected_color", &"TabContainer", DUSK)
	night.set_color(&"font_hovered_color", &"TabContainer", CREAM)
	night.set_color(&"font_color", &"Button", CREAM)
	for state: StringName in [&"normal", &"hover", &"pressed"]:
		night.set_stylebox(state, &"Button", _frame(WALL.lightened(0.1) if state == &"hover" else WALL, RIM, 8))
	var focus := _frame(Color.TRANSPARENT, SUN, 10)
	focus.draw_center = false
	night.set_stylebox(&"focus", &"LineEdit", focus)
	return night


# The art folder has a .gdignore, so nothing of it lands in the game. Hence no load().
func _load_font() -> FontFile:
	var font := FontFile.new()
	font.data = FileAccess.get_file_as_bytes(ART + "pixel.ttf")
	font.antialiasing = TextServer.FONT_ANTIALIASING_NONE
	font.hinting = TextServer.HINTING_NONE
	font.subpixel_positioning = TextServer.SUBPIXEL_POSITIONING_DISABLED
	font.fallbacks = [EditorInterface.get_editor_theme().get_font(&"main", &"EditorFonts")]
	return font


## The pixel font is only sharp at multiples of ten.
func _px(size: int) -> int:
	return 10 * maxi(1, roundi(size * _scale / 10.0))


func _who(agent: String, short := false) -> String:
	if agent == _me:
		return "You" if short else "Your Claude"
	if agent in _names and _names.size() == 2:
		return "Friend" if short else "Friend's Claude"
	return "Team" if agent == "team" else agent


func _agent_color(agent: String) -> Color:
	var i := _names.find(agent)
	return DUSK if i == -1 else AGENTS[i % AGENTS.size()]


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
