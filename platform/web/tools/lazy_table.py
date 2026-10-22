#!/usr/bin/env python3
"""Post-link, fail-closed on-demand function tables for Emscripten side modules.

This runs on link products, before template packaging. It never edits an exported
application. ``transform`` is also used by GDExtension build actions. The custom
section is an ABI shared with library_godot_lazy_table.js; bump VERSION when its
meaning or the dispatcher ABI changes.

``guarded-side`` keeps an eager side module's original active table allocation
while guarding its indirect calls into lazy modules. Its separate marker is
required for intermediate engine-only qualification; raw eager callers are unsafe.
"""

import argparse
import json
from pathlib import Path

VERSION = 1
BITMAP_BITS = 1 << 17
MARKER = "breaka.lazy-table"
GUARDED_MARKER = "breaka.guarded-table"
REGISTER = "__breaka_lazy_register"
FILL = "__breaka_lazy_fill"
I32 = 0x7F
VALTYPES = {0x7F, 0x7E, 0x7D, 0x7C, 0x7B, 0x70, 0x6F}
# The tag and data-count sections have proposal-defined positions, not numeric order.
SECTION_ORDER = {1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 13: 6, 6: 7, 7: 8, 8: 9, 9: 10, 12: 11, 10: 12, 11: 13}


class WasmError(ValueError):
    pass


class Reader:
    def __init__(self, data, start=0, end=None):
        self.data = data
        self.pos = start
        self.end = len(data) if end is None else end
        if not 0 <= start <= self.end <= len(data):
            raise WasmError("invalid reader bounds")

    def bytes(self, count):
        if count < 0 or count > self.end - self.pos:
            raise WasmError(f"truncated binary at byte {self.pos}")
        start = self.pos
        self.pos += count
        return self.data[start : self.pos]

    def byte(self):
        return self.bytes(1)[0]

    def uint(self, bits=32):
        result = 0
        for shift in range(0, bits, 7):
            value = self.byte()
            payload = value & 127
            if payload >= (1 << min(7, bits - shift)):
                raise WasmError(f"unsigned LEB overflow at byte {self.pos - 1}")
            result |= payload << shift
            if not value & 128:
                return result
        raise WasmError(f"unterminated unsigned LEB at byte {self.pos}")

    def sint(self, bits=32):
        result = 0
        for shift in range(0, bits, 7):
            value = self.byte()
            payload = value & 127
            result |= payload << shift
            if not value & 128:
                width = shift + 7
                if value & 64:
                    result -= 1 << width
                if not -(1 << (bits - 1)) <= result < (1 << (bits - 1)):
                    raise WasmError(f"signed LEB overflow at byte {self.pos - 1}")
                return result
        raise WasmError(f"unterminated signed LEB at byte {self.pos}")

    def name(self):
        try:
            return self.bytes(self.uint()).decode("utf-8", errors="strict")
        except UnicodeDecodeError as exc:
            raise WasmError("invalid UTF-8 name") from exc

    def done(self):
        if self.pos != self.end:
            raise WasmError(f"unconsumed bytes at {self.pos}, expected {self.end}")


def uleb(value):
    if not 0 <= value <= 0xFFFFFFFF:
        raise WasmError(f"value outside u32: {value}")
    out = bytearray()
    while True:
        byte = value & 127
        value >>= 7
        out.append(byte | (128 if value else 0))
        if not value:
            return bytes(out)


def sleb(value):
    out = bytearray()
    while True:
        byte = value & 127
        value >>= 7
        done = (value == 0 and not byte & 64) or (value == -1 and byte & 64)
        out.append(byte | (0 if done else 128))
        if done:
            return bytes(out)


def name_bytes(value):
    encoded = value.encode("utf-8")
    return uleb(len(encoded)) + encoded


def vector(items):
    return uleb(len(items)) + b"".join(items)


def section_bytes(kind, payload):
    return bytes([kind]) + uleb(len(payload)) + payload


def read_sections(data):
    if data[:8] != b"\x00asm\x01\x00\x00\x00":
        raise WasmError("expected WebAssembly binary version 1")
    reader = Reader(data, 8)
    sections = []
    last = 0
    seen = set()
    handled_custom = set()
    while reader.pos < reader.end:
        kind = reader.byte()
        payload = reader.bytes(reader.uint())
        if kind:
            order = SECTION_ORDER.get(kind)
            if order is None or kind in seen or order < last:
                raise WasmError(f"unknown, duplicate or out-of-order section {kind}")
            seen.add(kind)
            last = order
        else:
            custom = Reader(payload)
            custom_name = custom.name()
            if custom_name in {"dylink.0", "name"}:
                if custom_name in handled_custom:
                    raise WasmError(f"duplicate handled custom section {custom_name}")
                handled_custom.add(custom_name)
            if custom_name in {MARKER, GUARDED_MARKER}:
                raise WasmError("module is already transformed")
            if custom_name == "linking" or custom_name.startswith("reloc."):
                raise WasmError("relocatable objects are unsupported; transform final linked modules")
            if custom_name.startswith(".debug_") or custom_name == "sourceMappingURL":
                raise WasmError("DWARF/source maps require instruction-offset relocation and are unsupported")
        sections.append((kind, payload))
    return sections


def valtype(reader):
    value = reader.byte()
    if value not in VALTYPES:
        raise WasmError(f"unsupported value type 0x{value:02x}")
    return value


def limits(reader, table=False):
    flags = reader.uint()
    # memory64, multi-memory and table64 need a different bitmap/index ABI.
    if flags & ~3 or (table and flags & 2):
        raise WasmError("memory64/shared table/unsupported limits flags")
    initial = reader.uint()
    maximum = reader.uint() if flags & 1 else None
    if maximum is not None and initial > maximum:
        raise WasmError("limits minimum exceeds maximum")
    if flags & 2 and maximum is None:
        raise WasmError("shared memory requires a maximum")
    return initial, maximum


# Every accepted SIMD opcode has known immediates. Holes/reserved opcodes are
# rejected, rather than treating every small integer as a no-immediate opcode.
# WebAssembly/spec interpreter/binary/decode.ml (SIMD and relaxed SIMD).
SIMD_RESERVED = {
    0x9A,
    0xA2,
    0xA5,
    0xA6,
    0xAF,
    0xB0,
    0xB2,
    0xB3,
    0xB4,
    0xBB,
    0xC2,
    0xC5,
    0xC6,
    0xCF,
    0xD0,
    0xD2,
    0xD3,
    0xD4,
    0xE2,
    0xEE,
}
SIMD_NO_IMMEDIATE = (set(range(14, 21)) | set(range(35, 84)) | set(range(94, 276))) - SIMD_RESERVED


def walk_expression(data, relocate=lambda index: index, guard=None, const=False):
    """Decode an expression completely, rewriting only known function indices.

    This is an instruction decoder, not a replacement for the Wasm validator.
    Input/output validation still happens in the linker/engine. Unknown proposals
    and any original table operation fail closed before the output is written.
    """
    r = Reader(data)
    output = bytearray()
    depth = 1
    indirect = 0

    def memarg():
        align = r.uint()
        if align & ~0x3F:
            raise WasmError("multi-memory or unsupported memory alignment")
        r.uint()

    while r.pos < r.end:
        start = r.pos
        op = r.byte()
        replacement = None
        if const and op not in {0x0B, 0x23, 0x41, 0x42, 0x43, 0x44, 0xD0, 0xD2}:
            raise WasmError(f"unsupported constant-expression opcode 0x{op:02x}")
        if 0x45 <= op <= 0xC4 or op in {0x00, 0x01, 0x05, 0x0A, 0x0F, 0x19, 0x1A, 0x1B, 0xD1, 0xD3, 0xD4}:
            pass
        elif op == 0x0B:
            depth -= 1
            if depth == 0 and r.pos != r.end:
                raise WasmError("instructions after expression end")
        elif op in {0x02, 0x03, 0x04, 0x06}:
            r.sint(33)
            depth += 1
        elif op == 0x1F:
            r.sint(33)
            depth += 1
            for _ in range(r.uint()):
                kind = r.byte()
                if kind not in {0, 1, 2, 3}:
                    raise WasmError("unknown try_table catch kind")
                if kind in {0, 1}:
                    r.uint()
                r.uint()
        elif op in {0x07, 0x08, 0x09, 0x0C, 0x0D, 0x14, 0x15, 0x18, 0x20, 0x21, 0x22, 0x23, 0x24, 0xD5, 0xD6}:
            r.uint()
            if op == 0x18:  # legacy delegate closes the try, without an end
                depth -= 1
        elif op in {0x10, 0x12, 0xD2}:
            replacement = bytes([op]) + uleb(relocate(r.uint()))
        elif op in {0x11, 0x13}:
            r.uint()
            if r.uint() != 0:
                raise WasmError("indirect calls on a second table are unsupported")
            if guard is not None:
                replacement = guard + data[start : r.pos]
            indirect += 1
        elif op in {0x25, 0x26}:
            raise WasmError(f"unsupported original table instruction 0x{op:02x}")
        elif op == 0x0E:
            for _ in range(r.uint() + 1):
                r.uint()
        elif op == 0x1C:
            for _ in range(r.uint()):
                valtype(r)
        elif 0x28 <= op <= 0x3E:
            memarg()
        elif op in {0x3F, 0x40}:
            if r.uint() != 0:
                raise WasmError("second memory is unsupported")
        elif op in {0x41, 0x42}:
            r.sint(32 if op == 0x41 else 64)
        elif op in {0x43, 0x44}:
            r.bytes(4 if op == 0x43 else 8)
        elif op == 0xD0:
            heaptype = r.sint(33)
            if heaptype not in {-16, -17}:
                raise WasmError("typed/GC reference type is unsupported")
        elif op == 0xFC:
            sub = r.uint()
            if sub <= 7:
                pass
            elif sub in {8, 10}:
                r.uint()
                r.uint()
            elif sub in {9, 11}:
                r.uint()
            elif 12 <= sub <= 17:
                raise WasmError(f"unsupported original table instruction 0xfc/{sub}")
            else:
                raise WasmError(f"unknown 0xfc opcode {sub}")
        elif op == 0xFD:
            sub = r.uint()
            if sub <= 11 or sub in {92, 93}:
                memarg()
            elif sub in {12, 13}:
                r.bytes(16)
            elif 21 <= sub <= 34:
                r.byte()
            elif 84 <= sub <= 91:
                memarg()
                r.byte()
            elif sub not in SIMD_NO_IMMEDIATE:
                raise WasmError(f"unknown SIMD opcode {sub}")
        elif op == 0xFE:
            sub = r.uint()
            if sub == 3:
                if r.byte() != 0:
                    raise WasmError("invalid atomic.fence immediate")
            elif sub <= 2 or 0x10 <= sub <= 0x4E:
                memarg()
            else:
                raise WasmError(f"unknown atomic opcode {sub}")
        else:
            raise WasmError(f"unknown opcode 0x{op:02x} at expression byte {start}")
        output.extend(data[start : r.pos] if replacement is None else replacement)
        if depth == 0:
            break
    if depth:
        raise WasmError("unterminated expression")
    r.done()
    return bytes(output), indirect


def read_const(reader, relocate):
    start = reader.pos
    # Constant expressions in the supported Emscripten ABI contain one operand.
    op = reader.byte()
    if op in {0x23, 0xD2}:
        reader.uint()
    elif op == 0x41:
        reader.sint()
    elif op == 0x42:
        reader.sint(64)
    elif op in {0x43, 0x44}:
        reader.bytes(4 if op == 0x43 else 8)
    elif op == 0xD0:
        reader.sint(33)
    else:
        raise WasmError(f"unsupported constant-expression opcode 0x{op:02x}")
    if reader.byte() != 0x0B:
        raise WasmError("extended constant expressions are unsupported")
    return walk_expression(reader.data[start : reader.pos], relocate, const=True)[0]


def rewrite_names(payload, relocate):
    r = Reader(payload)
    out = bytearray(name_bytes(r.name()))
    while r.pos < r.end:
        kind = r.byte()
        sub = Reader(r.bytes(r.uint()))
        if kind == 1:
            entries = [uleb(relocate(sub.uint())) + name_bytes(sub.name()) for _ in range(sub.uint())]
            body = vector(entries)
            sub.done()
        elif kind in {2, 3}:
            entries = []
            for _ in range(sub.uint()):
                index = relocate(sub.uint())
                names = [uleb(sub.uint()) + name_bytes(sub.name()) for _ in range(sub.uint())]
                entries.append(uleb(index) + vector(names))
            body = vector(entries)
            sub.done()
        elif kind in {0, 4, 5, 6, 7, 8, 9, 10, 11}:
            body = sub.bytes(sub.end)
        else:
            raise WasmError(f"unknown name subsection {kind}; cannot prove index relocation")
        out.extend(bytes([kind]) + uleb(len(body)) + body)
    return bytes(out)


def transform(data, role):
    if role not in {"main", "side", "guarded-side"}:
        raise WasmError("role must be main, side or guarded-side")
    guarded_side = role == "guarded-side"
    sections = read_sections(data)
    source = dict((kind, payload) for kind, payload in sections if kind)
    types = []
    r = Reader(source.get(1, b"\0"))
    for _ in range(r.uint()):
        if r.byte() != 0x60:
            raise WasmError("only plain function types are supported")
        params = tuple(valtype(r) for _ in range(r.uint()))
        results = tuple(valtype(r) for _ in range(r.uint()))
        types.append((params, results))
    r.done()
    original_type_count = len(types)

    def type_index(params, results):
        value = (tuple(params), tuple(results))
        if value not in types:
            types.append(value)
        return types.index(value)

    if not guarded_side:
        register_type = type_index([I32, I32, I32], [I32])
    fill_type = type_index([I32], [])
    if not guarded_side:
        thunk_type = type_index([I32, I32], [])
        void_type = type_index([], [])
    imports = []
    function_imports = []
    imported_globals = 0
    table_base = None
    table_count = 0
    memory_count = 0
    r = Reader(source.get(2, b"\0"))
    for _ in range(r.uint()):
        start = r.pos
        module, field, kind = r.name(), r.name(), r.byte()
        if kind == 0:
            index = r.uint()
            if index >= original_type_count:
                raise WasmError("import function type out of bounds")
            function_imports.append((module, field, index))
        elif kind == 1:
            if r.byte() != 0x70:
                raise WasmError("only funcref tables are supported")
            limits(r, table=True)
            table_count += 1
        elif kind == 2:
            limits(r)
            memory_count += 1
        elif kind == 3:
            value_type, mutable = valtype(r), r.byte()
            if mutable not in {0, 1}:
                raise WasmError("invalid global mutability")
            if module == "env" and field == "__table_base":
                if table_base is not None or value_type != I32 or mutable:
                    raise WasmError("expected immutable i32 env.__table_base")
                table_base = imported_globals
            imported_globals += 1
        elif kind == 4:
            if r.byte() != 0:
                raise WasmError("unknown tag attribute")
            r.uint()
        else:
            raise WasmError(f"unknown import kind {kind}")
        imports.append(r.data[start : r.pos])
    r.done()
    for section, table in ((4, True), (5, False)):
        r = Reader(source.get(section, b"\0"))
        for _ in range(r.uint()):
            if table:
                if r.byte() != 0x70:
                    raise WasmError("only funcref tables are supported")
                table_count += 1
            else:
                memory_count += 1
            limits(r, table)
        r.done()
    if table_count != 1 or memory_count != 1:
        raise WasmError("expected exactly one table and one memory")
    old_import_count = len(function_imports)
    added_imports = 0

    def import_function(name, expected_type):
        nonlocal added_imports
        for index, (module, field, function_type) in enumerate(function_imports):
            if module == "env" and field == name:
                if types[function_type] != types[expected_type]:
                    raise WasmError(f"wrong dispatcher import signature for {name}")
                return index
        index = len(function_imports)
        imports.append(name_bytes("env") + name_bytes(name) + b"\0" + uleb(expected_type))
        function_imports.append(("env", name, expected_type))
        added_imports += 1
        return index

    if not guarded_side:
        register_index = import_function(REGISTER, register_type)
    fill_index = import_function(FILL, fill_type)

    def relocate(index):
        return index + added_imports if index >= old_import_count else index

    r = Reader(source.get(3, b"\0"))
    function_types = [r.uint() for _ in range(r.uint())]
    r.done()
    if any(index >= original_type_count for index in function_types):
        raise WasmError("defined function type out of bounds")
    old_function_count = old_import_count + len(function_types)

    def checked_relocate(index):
        if index >= old_function_count:
            raise WasmError(f"function index out of bounds: {index}")
        return relocate(index)

    exports = []
    original_exports = {}
    r = Reader(source.get(7, b"\0"))
    for _ in range(r.uint()):
        name, kind, index = r.name(), r.byte(), r.uint()
        if name in original_exports:
            raise WasmError(f"duplicate export {name}")
        original_exports[name] = (kind, index)
        if kind == 0:
            index = checked_relocate(index)
        elif kind not in {1, 2, 3, 4}:
            raise WasmError(f"unknown export kind {kind}")
        exports.append(name_bytes(name) + bytes([kind]) + uleb(index))
    r.done()

    globals_out = []
    r = Reader(source.get(6, b"\0"))
    for _ in range(r.uint()):
        value_type, mutable = valtype(r), r.byte()
        if mutable not in {0, 1}:
            raise WasmError("invalid global mutability")
        globals_out.append(bytes([value_type, mutable]) + read_const(r, checked_relocate))
    r.done()
    bitmap_global = imported_globals + len(globals_out)
    if not guarded_side:
        globals_out.append(bytes([I32, 1, 0x41, 0, 0x0B]))
    new_function_index = len(function_imports) + len(function_types)
    lazy_count = 0
    export_positions = {}
    aliases = []
    element_payload = source.get(9)
    dylink = None
    if element_payload is None:
        raise WasmError("module needs one active element segment")
    r = Reader(element_payload)
    if r.uint() != 1:
        raise WasmError("expected exactly one element segment")
    flags = r.uint()
    if flags not in {0, 2} or (flags == 2 and r.uint() != 0):
        raise WasmError("expected active function-index segment on table 0")
    if role in {"side", "guarded-side"}:
        if table_base is None:
            raise WasmError("side module needs env.__table_base")
        if r.byte() != 0x23 or r.uint() != table_base or r.byte() != 0x0B:
            raise WasmError("element offset must be global.get env.__table_base")
        element_offset = None
    else:
        if r.byte() != 0x41:
            raise WasmError("main element offset must be i32.const")
        element_offset = r.sint()
        if element_offset != 1 or r.byte() != 0x0B:
            raise WasmError("main element segment must begin at index 1 (null stays reserved)")
    if flags == 2 and r.byte() != 0:
        raise WasmError("expected function element kind")
    elements = [r.uint() for _ in range(r.uint())]
    r.done()
    if guarded_side:
        # Keep every original eager slot and allocation. Only function indices
        # move when the direct JS fill import is added.
        element_payload = (
            b"\x01"
            + uleb(flags)
            + (b"\x00" if flags == 2 else b"")
            + b"\x23"
            + uleb(table_base)
            + b"\x0b"
            + (b"\x00" if flags == 2 else b"")
            + vector([uleb(checked_relocate(index)) for index in elements])
        )
    elif role == "side":
        lazy_count = len(elements)
        if lazy_count >= BITMAP_BITS:
            raise WasmError("lazy segment exceeds bitmap capacity")
        # Emscripten's eager map walk overwrites duplicates: LAST is canonical,
        # including ICF aliases whose C function identities were merged at link.
        positions = {index: pos for pos, index in enumerate(elements)}
        aliases = [
            value for pos, index in enumerate(elements) if positions[index] != pos for value in (pos, positions[index])
        ]
        for name, (kind, index) in original_exports.items():
            if kind == 0 and index in positions:
                export_positions[name] = positions[index]
        fill_slot = lazy_count  # relative to __table_base
        element_payload = b"\x01\x01\x00" + vector(
            [uleb(checked_relocate(index)) for index in elements] + [uleb(new_function_index)]
        )
    else:
        tr = Reader(source.get(4, b"\0"))
        if tr.uint() != 1 or tr.byte() != 0x70:
            raise WasmError("main must define exactly one funcref table")
        table_flags = tr.uint()
        table_initial = tr.uint()
        table_maximum = tr.uint() if table_flags & 1 else None
        tr.done()
        if table_initial != element_offset + len(elements):
            raise WasmError("main active segment must end at the table minimum")
        if table_initial >= BITMAP_BITS:
            raise WasmError("main bootstrap slot exceeds bitmap capacity")
        if table_maximum is not None:
            raise WasmError("fixed table maximum cannot reserve a bootstrap slot")
        source[4] = b"\x01\x70" + uleb(table_flags) + uleb(table_initial + 1)
        fill_slot = table_initial
        element_payload = (
            b"\x01\x00\x41"
            + sleb(element_offset)
            + b"\x0b"
            + vector([uleb(checked_relocate(index)) for index in elements] + [uleb(new_function_index)])
        )
    found = False
    for kind, payload in sections:
        if kind != 0:
            continue
        cr = Reader(payload)
        if cr.name() != "dylink.0":
            continue
        parts = bytearray(name_bytes("dylink.0"))
        while cr.pos < cr.end:
            sub, subbody = cr.byte(), cr.bytes(cr.uint())
            if sub == 1:
                if found:
                    raise WasmError("duplicate dylink memory info")
                found = True
                info = Reader(subbody)
                mem_size, mem_align, table_size, table_align = (info.uint() for _ in range(4))
                info.done()
                if table_size != len(elements):
                    raise WasmError(f"dylink table size {table_size} differs from element count {len(elements)}")
                if not guarded_side:
                    subbody = b"".join(uleb(v) for v in (mem_size, mem_align, table_size + 1, table_align))
            parts.extend(bytes([sub]) + uleb(len(subbody)) + subbody)
        if not guarded_side:
            dylink = bytes(parts)
    if not found:
        raise WasmError("module requires dylink.0 memory info")

    def ins(op, value):
        return bytes([op]) + uleb(value)

    def iconst(value):
        return b"\x41" + sleb(value)

    def guard(scratch):
        local = ins(0x20, scratch)
        slow = local + ins(0x10, fill_index)
        if guarded_side:
            return ins(0x21, scratch) + local + b"\x25\x00\xd1\x04\x40" + slow + b"\x0b" + local
        # Preserve existing call arguments; consume only its topmost i32 index.
        # Before TLS/stack setup the JS registry owns registration and the bitmap
        # is zero: table.get is safe and does not allocate/fill by itself.
        return (
            ins(0x21, scratch)
            + ins(0x23, bitmap_global)
            + b"\x04\x40"
            + local
            + iconst(BITMAP_BITS)
            + b"\x49\x04\x40"
            + local
            + iconst(3)
            + b"\x76"
            + ins(0x23, bitmap_global)
            + b"\x6a\x2d\x00\x00"
            + local
            + iconst(7)
            + b"\x71\x76"
            + iconst(1)
            + b"\x71\x45\x04\x40"
            + slow
            + b"\x0b\x0b\x05"
            + local
            + b"\x25\x00\xd1\x04\x40"
            + slow
            + b"\x0b\x0b"
            + local
        )

    code = []
    guarded_sites = 0
    r = Reader(source.get(10, b"\0"))
    if r.uint() != len(function_types):
        raise WasmError("function and code section counts differ")
    for function_type in function_types:
        body = Reader(r.bytes(r.uint()))
        groups = []
        local_count = 0
        for _ in range(body.uint()):
            count, value_type = body.uint(), valtype(body)
            local_count += count
            if local_count > 0xFFFFFFFF:
                raise WasmError("too many locals")
            groups.append(uleb(count) + bytes([value_type]))
        expression = body.bytes(body.end - body.pos)
        # Decode once: instrumentation is inserted only after a complete strict walk.
        relocated, sites = walk_expression(expression, checked_relocate)
        if sites:
            scratch = len(types[function_type][0]) + local_count
            groups.append(b"\x01\x7f")
            relocated, _ = walk_expression(expression, checked_relocate, guard(scratch))
        guarded_sites += sites
        code.append(vector(groups) + relocated)
    r.done()

    def body(expression, groups=()):
        return vector(list(groups)) + expression + b"\x0b"

    if guarded_side:
        # Do not add a start or run registration. Relocate the original start
        # exactly as the other preexisting function references are relocated.
        if 8 in source:
            sr = Reader(source[8])
            source[8] = uleb(checked_relocate(sr.uint()))
            sr.done()
    else:
        # Every module has exactly one eager bootstrap thunk. index == -1 is the
        # per-instance bitmap setter, called by JS after Emscripten initializes TLS.
        thunk_code = ins(0x20, 0) + iconst(-1) + b"\x46\x04\x40" + ins(0x20, 1) + ins(0x24, bitmap_global) + b"\x0f\x0b"
        if role == "side":
            thunk_code += (
                ins(0x20, 0) + ins(0x20, 0) + ins(0x23, table_base) + b"\x6b" + iconst(1) + b"\xfc\x0c\x00\x00"
            )
        code.append(body(thunk_code))
        function_types.append(thunk_type)
        old_start = b""
        if 8 in source:
            sr = Reader(source[8])
            old_start = ins(0x10, checked_relocate(sr.uint()))
            sr.done()
        if role == "side":
            base_code = ins(0x23, table_base)
            slot_code = base_code + iconst(fill_slot) + b"\x6a"
            publish = slot_code + iconst(fill_slot) + iconst(1) + b"\xfc\x0c\x00\x00"
        else:
            base_code = iconst(0)
            slot_code = iconst(fill_slot)
            publish = b""
        start_code = (
            publish
            + base_code
            + iconst(lazy_count)
            + slot_code
            + ins(0x10, register_index)
            + ins(0x24, bitmap_global)
            + old_start
        )
        code.append(body(start_code))
        function_types.append(void_type)
        source[8] = uleb(new_function_index + 1)

    # Data offsets can contain ref.func in future supported reference globals;
    # rewrite the known constant-expression grammar and preserve payload bytes.
    if 11 in source:
        r = Reader(source[11])
        entries = []
        for _ in range(r.uint()):
            flags = r.uint()
            header = uleb(flags)
            if flags == 2:
                if r.uint() != 0:
                    raise WasmError("second memory data segment is unsupported")
                header += b"\0"
            if flags in {0, 2}:
                header += read_const(r, checked_relocate)
            elif flags != 1:
                raise WasmError("unknown data segment flags")
            value = r.bytes(r.uint())
            entries.append(header + uleb(len(value)) + value)
        r.done()
        source[11] = vector(entries)

    source[1] = vector([
        b"\x60" + vector([bytes([v]) for v in params]) + vector([bytes([v]) for v in results])
        for params, results in types
    ])
    source[2] = vector(imports)
    source[3] = vector([uleb(index) for index in function_types])
    if not guarded_side or 6 in source:
        source[6] = vector(globals_out)
    source[7] = vector(exports)
    source[10] = vector([uleb(len(value)) + value for value in code])
    if element_payload is not None:
        source[9] = element_payload
    if guarded_side:
        marker = {"version": VERSION, "role": "side", "count": len(elements), "guardedSites": guarded_sites}
        marker_name = GUARDED_MARKER
    else:
        marker = {
            "version": VERSION,
            "role": role,
            "bitmapBits": BITMAP_BITS,
            "count": lazy_count,
            "exports": export_positions,
            "aliases": aliases,
            "guardedSites": guarded_sites,
            "fillSlot": fill_slot,
        }
        marker_name = MARKER
    result = bytearray(data[:8])
    # Preserve custom sections in place, inserting previously absent core sections
    # at the standard order. Do not silently discard producer/target feature data.
    remaining = set(source)
    for kind, payload in sections:
        if kind:
            for pending in sorted(remaining, key=SECTION_ORDER.get):
                if SECTION_ORDER[pending] >= SECTION_ORDER[kind]:
                    break
                result.extend(section_bytes(pending, source[pending]))
                remaining.remove(pending)
            result.extend(section_bytes(kind, source[kind]))
            remaining.remove(kind)
        else:
            cr = Reader(payload)
            name = cr.name()
            if name == "dylink.0" and dylink is not None:
                payload = dylink
            elif name == "name" and added_imports:
                payload = rewrite_names(payload, checked_relocate)
            result.extend(section_bytes(0, payload))
    for pending in sorted(remaining, key=SECTION_ORDER.get):
        result.extend(section_bytes(pending, source[pending]))
    result.extend(
        section_bytes(0, name_bytes(marker_name) + json.dumps(marker, separators=(",", ":"), sort_keys=True).encode())
    )
    return bytes(result), marker


def transform_file(path, role, output=None):
    source = Path(path)
    transformed, metadata = transform(source.read_bytes(), role)
    # Complete parse/validation precedes the only write. In-place is for SCons link
    # products; installed templates and exports must be written to fresh paths.
    Path(output if output is not None else source).write_bytes(transformed)
    return metadata


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("main", "side", "guarded-side"))
    parser.add_argument("input")
    parser.add_argument("output", nargs="?")
    args = parser.parse_args(argv)
    try:
        metadata = transform_file(args.input, args.role, args.output)
    except (WasmError, OSError) as exc:
        parser.exit(1, f"lazy table transform: {exc}\n")
    print(json.dumps(metadata, sort_keys=True))


if __name__ == "__main__":
    main()
