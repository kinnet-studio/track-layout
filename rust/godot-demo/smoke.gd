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
	var file := FileAccess.open("res://godot-report.json", FileAccess.WRITE)
	if file == null:
		push_error("Cannot write report")
		quit(1)
		return
	file.store_string(JSON.stringify(report, "  "))
	quit(0)
