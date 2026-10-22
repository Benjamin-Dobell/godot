"""Strict parser + real Wasm fixture tests; every generated artifact is retained.

Use --output-parent /existing/directory to select the retained scratch parent.
"""

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import unittest
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT_PARENT = Path(
    os.environ.get("GODOT_LAZY_TABLE_TEST_OUTPUT_PARENT")
    or os.environ.get("TMPDIR")
    or os.environ.get("TEMP")
    or os.environ.get("TMP")
    or ("/tmp" if os.name == "posix" else os.getcwd())
)
SPEC = importlib.util.spec_from_file_location("lazy_table", ROOT / "lazy_table.py")
assert SPEC is not None and SPEC.loader is not None
lazy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(lazy)


class LazyTableTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        parent = OUTPUT_PARENT.expanduser().resolve()
        if not parent.is_dir():
            raise ValueError(f"retained output parent must already exist: {parent}")
        # Do not ask tempfile to discover a default directory: CPython's first
        # discovery probes candidates by creating and unlinking a file.
        cls.scratch = parent / ("godot-lazy-table-tests-" + uuid.uuid4().hex)
        cls.scratch.mkdir(mode=0o700)
        cls.wasm_as = os.environ.get("WASM_AS") or shutil.which("wasm-as")
        cls.wasm_opt = os.environ.get("WASM_OPT") or shutil.which("wasm-opt")
        if not cls.wasm_as:
            emsdk = Path("/opt/homebrew/Cellar/emscripten/4.0.19/libexec/binaryen/bin")
            if (emsdk / "wasm-as").exists():
                cls.wasm_as = str(emsdk / "wasm-as")
                cls.wasm_opt = str(emsdk / "wasm-opt")
        if not cls.wasm_as or not shutil.which("node"):
            raise unittest.SkipTest("requires Binaryen wasm-as and Node.js")
        cls.inputs = {}
        cls.outputs = {}
        for role, count in (("main", 2), ("side", 5)):
            target = cls.scratch / f"{role}.wasm"
            subprocess.run(
                [
                    cls.wasm_as,
                    str(ROOT / "tests" / "fixtures" / f"lazy_{role}.wat"),
                    "--all-features",
                    "-g",
                    "-o",
                    str(target),
                ],
                check=True,
            )
            data = target.read_bytes()
            info = b"\0\0" + lazy.uleb(count) + b"\0"
            custom = lazy.section_bytes(0, lazy.name_bytes("dylink.0") + b"\x01" + lazy.uleb(len(info)) + info)
            data = data[:8] + custom + data[8:]
            cls.inputs[role] = data
            transformed, metadata = lazy.transform(data, role)
            output = cls.scratch / f"{role}.lazy.wasm"
            output.write_bytes(transformed)
            cls.outputs[role] = (output, metadata)
            if cls.wasm_opt:
                subprocess.run(
                    [cls.wasm_opt, str(output), "--all-features", "-o", str(cls.scratch / f"{role}.validated.wasm")],
                    check=True,
                    capture_output=True,
                )
        transformed, metadata = lazy.transform(cls.inputs["side"], "guarded-side")
        guarded_output = cls.scratch / "side.guarded.wasm"
        guarded_output.write_bytes(transformed)
        cls.outputs["guarded-side"] = (guarded_output, metadata)
        if cls.wasm_opt:
            subprocess.run(
                [
                    cls.wasm_opt,
                    str(guarded_output),
                    "--all-features",
                    "-o",
                    str(cls.scratch / "guarded.validated.wasm"),
                ],
                check=True,
                capture_output=True,
            )
        print(f"Retained lazy-table test evidence: {cls.scratch}")

    def test_real_indirect_tail_bootstrap_bitmap_and_identity(self):
        result = subprocess.run(
            [
                "node",
                str(ROOT / "tests" / "lazy_table_runtime.cjs"),
                str(self.outputs["main"][0]),
                str(self.outputs["side"][0]),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        receipt = json.loads(result.stdout)
        self.assertTrue(receipt["ok"])
        self.assertEqual(receipt["fills"], 5)
        (self.scratch / "runtime-receipt.json").write_text(result.stdout)

    def test_metadata_uses_last_duplicate_position_without_export_additions(self):
        metadata = self.outputs["side"][1]
        self.assertEqual(metadata["exports"], {"target": 1, "alias": 1, "second": 2})
        self.assertEqual(metadata["count"], 5)
        self.assertEqual(metadata["fillSlot"], 5)
        self.assertEqual(metadata["aliases"], [0, 1, 3, 4], "includes duplicates of a non-exported function")
        self.assertEqual(self.outputs["main"][1]["aliases"], [])
        self.assertEqual(metadata["guardedSites"], 2)
        self.assertEqual(self.outputs["main"][1]["fillSlot"], 3)

    def test_names_and_passive_entries_retain_function_identity(self):
        data = self.outputs["side"][0].read_bytes()
        reader = lazy.Reader(data, 8)
        function_names = {}
        local_names = {}
        exported_target = None
        entries = None
        while reader.pos < reader.end:
            kind = reader.byte()
            section = lazy.Reader(reader.bytes(reader.uint()))
            if kind == 0 and section.name() == "name":
                while section.pos < section.end:
                    subkind = section.byte()
                    sub = lazy.Reader(section.bytes(section.uint()))
                    if subkind == 1:
                        function_names = {sub.uint(): sub.name() for _ in range(sub.uint())}
                    elif subkind == 2:
                        for _ in range(sub.uint()):
                            index = sub.uint()
                            local_names[index] = {sub.uint(): sub.name() for _ in range(sub.uint())}
            elif kind == 7:
                for _ in range(section.uint()):
                    name, export_kind, index = section.name(), section.byte(), section.uint()
                    if name == "target" and export_kind == 0:
                        exported_target = index
            elif kind == 9:
                self.assertEqual(section.uint(), 1)
                self.assertEqual(section.uint(), 1, "passive segment")
                self.assertEqual(section.byte(), 0, "function-index element kind")
                entries = [section.uint() for _ in range(section.uint())]
                section.done()
        self.assertIsNotNone(exported_target)
        self.assertEqual(function_names[exported_target], "target")
        self.assertEqual(entries[:2], [exported_target, exported_target])
        self.assertEqual(len(entries), 6, "original five entries plus bootstrap thunk")
        self.assertEqual(entries[3], entries[4], "unexported duplicate preserves the original identity")
        indirect = next(index for index, name in function_names.items() if name == "indirect")
        self.assertEqual(local_names[indirect], {0: "argument", 1: "pointer"})

    def test_refuses_second_transform(self):
        for original in ["main", "side", "guarded-side"]:
            for role in ["main", "side", "guarded-side"]:
                with (
                    self.subTest(original=original, role=role),
                    self.assertRaisesRegex(lazy.WasmError, "already transformed"),
                ):
                    lazy.transform(self.outputs[original][0].read_bytes(), role)

    def test_guarded_eager_side_calls_cold_lazy_engine_slots(self):
        result = subprocess.run(
            [
                "node",
                str(ROOT / "tests" / "guarded_table_runtime.cjs"),
                str(self.outputs["main"][0]),
                str(self.outputs["side"][0]),
                str(self.outputs["guarded-side"][0]),
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        receipt = json.loads(result.stdout)
        self.assertTrue(receipt["ok"])
        self.assertEqual(receipt["registrations"], 2)
        self.assertEqual(receipt["fills"], 4)
        (self.scratch / "guarded-runtime-receipt.json").write_text(result.stdout)

    def test_guarded_eager_preserves_allocation_active_entries_and_original_start(self):
        def sections(data):
            result = {}
            reader = lazy.Reader(data, 8)
            while reader.pos < reader.end:
                kind = reader.byte()
                payload = reader.bytes(reader.uint())
                if kind:
                    result[kind] = payload
                else:
                    custom = lazy.Reader(payload)
                    result[custom.name()] = payload
            return result

        before = sections(self.inputs["side"])
        after = sections(self.outputs["guarded-side"][0].read_bytes())
        self.assertEqual(before["dylink.0"], after["dylink.0"], "raw allocation metadata is unchanged")
        self.assertNotIn(lazy.MARKER, after)
        self.assertIn(lazy.GUARDED_MARKER, after)
        self.assertEqual(self.outputs["guarded-side"][1], {"version": 1, "role": "side", "count": 5, "guardedSites": 2})
        for kind in [3, 6, 7, 10]:
            self.assertEqual(
                lazy.Reader(before[kind]).uint(),
                lazy.Reader(after[kind]).uint(),
                "no extra function/global/export/code body",
            )
        self.assertEqual(
            lazy.Reader(after[8]).uint(), lazy.Reader(before[8]).uint() + 1, "existing start is relocated, not wrapped"
        )
        for payload in [before[9], after[9]]:
            element = lazy.Reader(payload)
            self.assertEqual(element.uint(), 1)
            self.assertEqual(element.uint(), 0, "original active segment retained")
            self.assertEqual(element.byte(), 0x23)
            element.uint()
            self.assertEqual(element.byte(), 0x0B)
            self.assertEqual(element.uint(), 5, "no bootstrap element appended")
        imports = lazy.Reader(after[2])
        function_names = []
        for _ in range(imports.uint()):
            module, name, kind = imports.name(), imports.name(), imports.byte()
            if kind == 0:
                imports.uint()
                function_names.append((module, name))
            elif kind == 1:
                imports.byte()
                lazy.limits(imports, table=True)
            elif kind == 2:
                lazy.limits(imports)
            elif kind == 3:
                imports.bytes(2)
        self.assertIn(("env", lazy.FILL), function_names)
        self.assertNotIn(("env", lazy.REGISTER), function_names)
        self.assertEqual(len(function_names), 2, "one original import plus fill only")

    def test_malformed_binary_and_leb_fail_closed(self):
        malformed = [
            b"",
            b"\0asm\2\0\0\0",
            b"\0asm\1\0\0\0\1\x80",
            b"\0asm\1\0\0\0\1\x80\x80\x80\x80\x10",
            b"\0asm\1\0\0\0\1\x02\x01",
        ]
        for data in malformed:
            with self.subTest(data=data.hex()), self.assertRaises(lazy.WasmError):
                lazy.transform(data, "side")

    def test_original_type_bounds_are_not_extended_by_generated_abi_types(self):
        original = dict((kind, payload) for kind, payload in lazy.read_sections(self.inputs["side"]) if kind)
        invalid_type = lazy.Reader(original[1]).uint()
        imported = lazy.Reader(original[2])
        imported.uint()
        imported.name()
        imported.name()
        self.assertEqual(imported.byte(), 0)
        type_start = imported.pos
        imported.uint()
        invalid_import = original[2][:type_start] + lazy.uleb(invalid_type) + original[2][imported.pos :]
        defined = lazy.Reader(original[3])
        defined.uint()
        type_start = defined.pos
        defined.uint()
        invalid_definition = original[3][:type_start] + lazy.uleb(invalid_type) + original[3][defined.pos :]
        for kind, replacement, message in [
            (2, invalid_import, "import function type out of bounds"),
            (3, invalid_definition, "defined function type out of bounds"),
        ]:
            data = self.inputs["side"][:8] + b"".join(
                lazy.section_bytes(section_kind, replacement if section_kind == kind else payload)
                for section_kind, payload in lazy.read_sections(self.inputs["side"])
            )
            with self.subTest(kind=kind), self.assertRaisesRegex(lazy.WasmError, message):
                lazy.transform(data, "side")

    def test_main_bootstrap_slot_must_fit_bitmap(self):
        capacity = lazy.BITMAP_BITS
        # A real large, otherwise supported main element shape: its existing
        # entries fit, but the newly appended bootstrap slot would be too high.
        replacements = {
            4: b"\x01\x70\x00" + lazy.uleb(capacity),
            9: b"\x01\x00\x41\x01\x0b" + lazy.uleb(capacity - 1) + b"\x01" * (capacity - 1),
        }
        data = self.inputs["main"][:8] + b"".join(
            lazy.section_bytes(kind, replacements.get(kind, payload))
            for kind, payload in lazy.read_sections(self.inputs["main"])
        )
        with self.assertRaisesRegex(lazy.WasmError, "main bootstrap slot exceeds bitmap capacity"):
            lazy.transform(data, "main")

    def test_duplicate_rewritten_custom_sections_refused(self):
        for name in ["dylink.0", "name"]:
            data = self.inputs["side"] + lazy.section_bytes(0, lazy.name_bytes(name))
            with self.subTest(name=name), self.assertRaisesRegex(lazy.WasmError, "duplicate handled custom section"):
                lazy.transform(data, "side")

    def test_table_and_unknown_instructions_refused(self):
        for instruction in (
            [b"\x25\0", b"\x26\0"]
            + [b"\xfc" + lazy.uleb(n) + b"\0\0" for n in range(12, 18)]
            + [b"\xfb\0", b"\xfd\x9a\x01", b"\xfd\x94\x02", b"\xff"]
        ):
            with self.subTest(op=instruction.hex()), self.assertRaises(lazy.WasmError):
                lazy.walk_expression(instruction + b"\x0b")

    def test_expression_truncations_and_trailing_instructions_refused(self):
        for expression in [
            b"\x41\x80",
            b"\x43\0\0\x0b",
            b"\x0b\x01",
            b"\x02\x40\x0b",
            b"\x11\0\1\x0b",
            b"\xfe\3\1\x0b",
        ]:
            with self.subTest(expression=expression.hex()), self.assertRaises(lazy.WasmError):
                lazy.walk_expression(expression)

    def test_unknown_sections_and_relocation_custom_sections_refused(self):
        for section in [
            lazy.section_bytes(14, b""),
            lazy.section_bytes(0, lazy.name_bytes("reloc.CODE")),
            lazy.section_bytes(0, lazy.name_bytes("linking")),
            lazy.section_bytes(0, lazy.name_bytes(".debug_info")),
        ]:
            with self.subTest(section=section.hex()), self.assertRaises(lazy.WasmError):
                lazy.transform(self.inputs["side"] + section, "side")

    def test_second_table_and_wrong_element_offset_refused(self):
        for kind, replacement in [(4, b"\x01\x70\0\x01"), (9, b"\x01\0\x41\0\x0b\0")]:
            parts = []
            replaced = False
            for section_kind, payload in lazy.read_sections(self.inputs["side"]):
                if section_kind == kind:
                    payload = replacement
                    replaced = True
                parts.append(lazy.section_bytes(section_kind, payload))
            if not replaced:
                # Insert a defined table before global/export sections.
                parts = []
                for section_kind, payload in lazy.read_sections(self.inputs["side"]):
                    if not replaced and section_kind in {6, 7}:
                        parts.append(lazy.section_bytes(kind, replacement))
                        replaced = True
                    parts.append(lazy.section_bytes(section_kind, payload))
            with self.subTest(kind=kind), self.assertRaises(lazy.WasmError):
                lazy.transform(self.inputs["side"][:8] + b"".join(parts), "side")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--output-parent", type=Path, default=OUTPUT_PARENT)
    arguments, unittest_arguments = parser.parse_known_args()
    OUTPUT_PARENT = arguments.output_parent
    unittest.main(argv=[sys.argv[0], *unittest_arguments])
