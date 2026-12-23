@tool
extends Control
## The night city behind the sign. art/city.mjs draws its pictures.

const ART := "res://addons/claude_team/art/"
const RAIL := 32 ## top of the train, counted from the bottom
const LIT: Array[Color] = [Color("ffd27a"), Color("ffb867"), Color("ffe7ad"), Color("8fd8ff"), Color("ff9ab8")]
const DARK := Color("0d0e27")
const STEP := 0.08

var _back := _picture("back")
var _front := _picture("front")
var _train := _picture("train")
var _windows: Array[Vector2i] = []
var _time := 0.0
var _since := 0.0


func _ready() -> void:
	texture_filter = CanvasItem.TEXTURE_FILTER_NEAREST
	clip_contents = true
	mouse_filter = Control.MOUSE_FILTER_IGNORE
	# Lit windows, found by looking at random spots of the picture. Some go dark now and then.
	var image := _front.get_image()
	var dice := RandomNumberGenerator.new()
	dice.seed = 7
	for i in 6000:
		var at := Vector2i(dice.randi_range(1, image.get_width() - 2), dice.randi_range(30, image.get_height() - 1))
		if LIT.any(func(c: Color) -> bool: return image.get_pixelv(at).is_equal_approx(c)):
			_windows.append(at)


func _process(delta: float) -> void:
	_since += delta
	# Every redraw wakes the whole editor, so only move while somebody can see it.
	if _since < STEP or not is_visible_in_tree() or not get_window().has_focus():
		return
	_time += STEP
	_since = 0.0
	queue_redraw()


func _draw() -> void:
	var wide := _back.get_width()
	var pixel := maxi(2, maxi(roundi(size.y / 105.0), ceili(size.x / wide)))
	draw_set_transform(Vector2(size.x - wide * pixel, size.y - _back.get_height() * pixel), 0.0, Vector2(pixel, pixel))
	draw_texture(_back, Vector2.ZERO)
	var bottom := _back.get_height()
	var trip := fposmod(_time * 46.0 + 300.0, wide + 700.0)
	draw_texture(_train, Vector2(floorf(trip) - _train.get_width(), bottom - RAIL))
	draw_texture(_front, Vector2.ZERO)
	for i in _windows.size():
		if (int(_time / 3.0 + i * 0.37) + i) % 6 == 0:
			draw_rect(Rect2(_windows[i], Vector2.ONE), DARK)
	var fall := fposmod(_time, 19.0) * 60.0 # a shooting star now and then
	if fall < 60.0:
		for k in 7:
			draw_rect(Rect2(Vector2(wide - 330 + fall - k * 2, 8 + int(fall / 2.0) - k), Vector2.ONE), Color(Color("fff4d3"), 1.0 - k * 0.14))


# The art folder has a .gdignore, so nothing of it lands in the game. Hence no load().
static func _picture(name: String) -> ImageTexture:
	var image := Image.new()
	image.load_png_from_buffer(FileAccess.get_file_as_bytes(ART + name + ".png"))
	return ImageTexture.create_from_image(image)
