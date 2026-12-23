@tool
extends Control
## The little monitor of one Claude: off, ready or typing.

const WIDE := 20
const HIGH := 16

var tint := Color.WHITE
var state := "offline"
var _tick := 0
var _since := 0.0


func _process(delta: float) -> void:
	_since += delta
	if _since < 0.16 or state == "offline" or not is_visible_in_tree() or not get_window().has_focus():
		return
	_since = 0.0
	_tick += 1
	queue_redraw()


func _draw() -> void:
	var pixel := floorf(minf(size.x / WIDE, size.y / HIGH))
	draw_set_transform(Vector2(0, floorf((size.y - HIGH * pixel) / 2.0)), 0.0, Vector2(pixel, pixel))
	_dot(Color("6b74c0"), 0, 0, 20, 13)
	_dot(Color("0a0c20"), 1, 1, 18, 11)
	_dot(Color("3c4280"), 8, 13, 4, 1)
	_dot(Color("6b74c0"), 5, 14, 10, 1)
	if state == "working":
		for row in 3:
			var n := (row + _tick / 3) % 7
			_dot([Color("ff7db0"), Color("8fe0b0"), tint][n % 3], 3 + (n * 5) % 4, 3 + row * 3, 2 + n % 3, 1)
			_dot(tint, 10 + n % 2, 3 + row * 3, 3 + (n * 3) % 5, 1)
	elif state == "idle":
		_dot(tint, 2, 2, 16, 9)
		var shut := _tick % 28 == 0
		for x: int in [6, 12]:
			_dot(Color("0a0c20"), x, 5 if shut else 4, 2, 1 if shut else 2)
		_dot(Color("0a0c20"), 7, 8, 6, 1)
		_dot(Color("0a0c20"), 6, 7, 1, 1)
		_dot(Color("0a0c20"), 13, 7, 1, 1)
	else:
		_dot(Color("23274f"), 4, 3, 4, 1)
		_dot(Color("23274f"), 3, 4, 2, 1)


func _dot(color: Color, x: int, y: int, w: int, h: int) -> void:
	draw_rect(Rect2(x, y, w, h), color)
