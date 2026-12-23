extends SceneTree

var max_error := {"query": 0.0, "segment": 0.0, "centerline": 0.0}

func _initialize() -> void:
	call_deferred("verify")

func compare(kind: String, label: String, actual: PackedFloat64Array, expected: Array) -> bool:
	if actual.size() != expected.size():
		push_error("%s %s wrong length: %d != %d" % [label, kind, actual.size(), expected.size()])
		return false
	for i in actual.size():
		var got: float = actual[i]
		var value = expected[i]
		if value == null:
			if not is_nan(got):
				push_error(label + " expected NaN")
				return false
			continue
		var tol: float = 1e-8 + absf(float(value)) * 1e-12
		if kind == "centerline":
			tol = 0.0001 if i >= 2 and (i - 2) % 4 == 2 else 0.002
		var error: float = absf(got - float(value))
		if not is_finite(got) or error > tol:
			push_error("%s %s at %d: %.12f != %.12f" % [label, kind, i, got, float(value)])
			return false
		max_error[kind] = maxf(max_error[kind], error)
	return true

func verify() -> void:
	if not ClassDB.class_exists("TrackLayoutRust"):
		push_error("TrackLayoutRust not registered")
		quit(1)
		return
	var ext: Object = ClassDB.instantiate("TrackLayoutRust")
	var fixtures = JSON.parse_string(FileAccess.get_file_as_string("res://fixtures.json"))
	if ext == null or not fixtures is Array or fixtures.is_empty():
		push_error("Missing extension or fixtures")
		quit(1)
		return
	var count := 0
	for f in fixtures:
		var controls := PackedFloat64Array(f.controls)
		if not compare("query", f.name, ext.call("query_curve", controls, PackedFloat64Array(f.ts)), f.query):
			quit(1)
			return
		if not compare("segment", f.name, ext.call("sample_segment", controls, f.from, f.to), f.segment):
			quit(1)
			return
		count += f.query.size() + f.segment.size()
		if f.centerline != null:
			if not compare("centerline", f.name, ext.call("sample_centerline", controls, f.spacing), f.centerline):
				quit(1)
				return
			count += f.centerline.size()
	# Exercise the actual native turnout method for both gauges and handedness.
	for gauge: float in [1.067, 1.435]:
		var a: PackedFloat64Array = ext.call("sample_turnout", PackedFloat64Array([0, 0, 1, 0, 150, 12, gauge, 0.065, 0.25]))
		var b: PackedFloat64Array = ext.call("sample_turnout", PackedFloat64Array([0, 0, 1, 0, 150, -12, gauge, 0.065, 0.25]))
		if a.size() < 42 or a[0] != 1 or a.size() != 22 + int(a[1]) * 10 or a.size() != b.size():
			push_error("Turnout wire header invalid")
			quit(1)
			return
		if absf(a[2] - 150 * sin(deg_to_rad(12.0))) > 1e-7 or absf(a[7] - (gauge + 0.065) / 2.0) > 1e-7 or absf(a[6] - a[7]) > 1e-7 or absf(a[5] - b[5]) > 1e-7 or absf(a[6] + b[6]) > 1e-7:
			push_error("Turnout endpoint, gauge or mirrored frog invalid")
			quit(1)
			return
		for i in range(22, a.size(), 10):
			if not is_finite(a[i + 4]) or absf(a[i + 4] - b[i + 4]) > 1e-7 or absf(a[i + 5] + b[i + 5]) > 1e-7 or absf(Vector2(a[i + 8], a[i + 9]).length() - 1.0) > 1e-6:
				push_error("Turnout mirrored samples or normal invalid")
				quit(1)
				return
		count += a.size() + b.size()
	for name in ["TrackGraphRust", "TrackLayingRust"]:
		if not ClassDB.class_exists(name):
			push_error(name + " not registered")
			quit(1)
			return
	var graph_failures: Array[String] = load("res://graph_smoke.gd").run()
	for failure in graph_failures:
		push_error(failure)
	if not graph_failures.is_empty():
		quit(1)
		return
	# A native-call benchmark; not a TypeScript speedup claim.
	var start := Time.get_ticks_usec()
	var checksum := 0
	for iteration in 1000:
		for f in fixtures:
			var samples: PackedFloat64Array = ext.call("sample_segment", PackedFloat64Array(f.controls), f.from, f.to)
			checksum += samples.size()
	var sample_ms: float = float(Time.get_ticks_usec() - start) / 1000.0 / 1000.0
	var report := {"runtime": Engine.get_version_info().string, "cases": fixtures.size(), "comparisons": count, "maxError": max_error, "segment_ms_per_batch": sample_ms, "segments_per_batch": fixtures.size(), "checksum": checksum}
	print("TRACK_RESULT ", JSON.stringify(report))
	if OS.has_feature("web"): # an exported project can't be written to
		quit(0)
		return
	var file := FileAccess.open("res://godot-report.json", FileAccess.WRITE)
	if file == null:
		push_error("Cannot write report")
		quit(1)
		return
	file.store_string(JSON.stringify(report, "  "))
	quit(0)
