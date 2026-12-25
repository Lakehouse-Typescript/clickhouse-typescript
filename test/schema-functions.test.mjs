import { test } from 'node:test';
import { checkAnswers, checkErrors } from './helpers/expressions.mjs';

// The expected values come from ClickHouse 26.10.2.103.
test('structureToProtobufSchema', () => checkAnswers({
  "SELECT structureToProtobufSchema('a_b Tuple(c_d Int8, e Tuple(f Int8)), `x.y` Array(Int8)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message A_b\\n    {\\n        int32 c_d = 1;\\n        message E\\n        {\\n            int32 f = 1;\\n        }\\n        E e = 2;\\n    }\\n    A_b a_b = 1;\\n    message X\\n    {\\n        repeated int32 y = 1;\\n    }\\n    X x = 2;\\n}\\n',
  "SELECT structureToProtobufSchema('`n.a` Array(Int8), `n.b` Array(String), c Int8', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 c = 1;\\n    message N\\n    {\\n        repeated int32 a = 1;\\n        repeated bytes b = 2;\\n    }\\n    N n = 2;\\n}\\n',
  "SELECT structureToProtobufSchema('`n.a` Array(Tuple(x Int8)), `n.b.c` String', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message N\\n    {\\n        message A\\n        {\\n            int32 x = 1;\\n        }\\n        repeated A a = 1;\\n        message B\\n        {\\n            bytes c = 1;\\n        }\\n        B b = 2;\\n    }\\n    N n = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('a Array(Array(Int8)), b Array(Array(Array(String))), c Array(Tuple(x Int8)), d Array(Nullable(Tuple(x Int8)))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message A\\n    {\\n        repeated int32 a = 1;\\n    }\\n    repeated A a = 1;\\n    message B\\n    {\\n        message B\\n        {\\n            repeated bytes b = 1;\\n        }\\n        repeated B b = 1;\\n    }\\n    repeated B b = 2;\\n    message C\\n    {\\n        int32 x = 1;\\n    }\\n    repeated C c = 3;\\n    message D\\n    {\\n        int32 x = 1;\\n    }\\n    repeated D d = 4;\\n}\\n',
  "SELECT structureToProtobufSchema('a Map(FixedString(3), UInt8)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    map<string, uint32> a = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('a LowCardinality(Nullable(String)), b Array(LowCardinality(Nullable(String)))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    bytes a = 1;\\n    repeated bytes b = 2;\\n}\\n',
  "SELECT structureToProtobufSchema('a Tuple(Int8), b Tuple(Int8, Tuple(Int8, Tuple(z Int8))), c Tuple(a_b Int8)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message A\\n    {\\n        int32 e1 = 1;\\n    }\\n    A a = 1;\\n    message B\\n    {\\n        int32 e1 = 1;\\n        message E2\\n        {\\n            int32 e1 = 1;\\n            message E2\\n            {\\n                int32 z = 1;\\n            }\\n            E2 e2 = 2;\\n        }\\n        E2 e2 = 2;\\n    }\\n    B b = 2;\\n    message C\\n    {\\n        int32 a_b = 1;\\n    }\\n    C c = 3;\\n}\\n',
  "SELECT structureToProtobufSchema('a Enum8(\\'x\\'=1,\\'y\\'=5,\\'Z\\'=-1), b Enum16(\\'a b\\'=0, \\'c\\'=1), c Array(Enum8(\\'q\\'=1))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    enum A\\n    {\\n        Z = 0;\\n        x = 1;\\n        y = 2;\\n    }\\n    A a = 1;\\n    enum B\\n    {\\n        a b = 0;\\n        c = 1;\\n    }\\n    B b = 2;\\n    enum C\\n    {\\n        q = 0;\\n    }\\n    repeated C c = 3;\\n}\\n',
  "SELECT structureToProtobufSchema('a Nullable(Enum8(\\'x\\'=1)), b Nullable(FixedString(2)), c Nullable(DateTime64(3))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    enum A\\n    {\\n        x = 0;\\n    }\\n    A a = 1;\\n    bytes b = 2;\\n    uint64 c = 3;\\n}\\n',
  "SELECT structureToProtobufSchema('a DateTime(\\'UTC\\'), b DateTime64(9,\\'UTC\\'), c Decimal32(2), d Date DEFAULT today(), e Int64 COMMENT \\'x\\' CODEC(ZSTD)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    uint32 a = 1;\\n    uint64 b = 2;\\n    bytes c = 3;\\n    uint32 d = 4;\\n    int64 e = 5;\\n}\\n',
  "SELECT structureToProtobufSchema('a Int16, b UInt16, c Int32, d UInt32, e Int64, f UInt64, g Float32, h Int8, i Decimal256(3), j Int256, k UInt128', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 a = 1;\\n    uint32 b = 2;\\n    int32 c = 3;\\n    uint32 d = 4;\\n    int64 e = 5;\\n    uint64 f = 6;\\n    float g = 7;\\n    int32 h = 8;\\n    bytes i = 9;\\n    bytes j = 10;\\n    bytes k = 11;\\n}\\n',
  "SELECT structureToProtobufSchema('a Bool, b Array(Bool), c Array(UInt8)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    bool a = 1;\\n    repeated bool b = 2;\\n    repeated uint32 c = 3;\\n}\\n',
  "SELECT structureToProtobufSchema('a Nested(x Int8, y String)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message A\\n    {\\n        repeated int32 x = 1;\\n        repeated bytes y = 2;\\n    }\\n    A a = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('a Nested(x Int8, y_z Array(String)), b Int8', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 b = 1;\\n    message A\\n    {\\n        repeated int32 x = 1;\\n        message Y_z\\n        {\\n            repeated bytes y_z = 1;\\n        }\\n        repeated Y_z y_z = 2;\\n    }\\n    A a = 2;\\n}\\n',
  "SELECT structureToProtobufSchema('a Point', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message A\\n    {\\n        double e1 = 1;\\n        double e2 = 2;\\n    }\\n    A a = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('a SimpleAggregateFunction(sum, UInt64)', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    uint64 a = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('`a``b` Int8', 'M')": 'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 a`b = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('message Int8, struct Int8, enum Int8', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 message = 1;\\n    int32 struct = 2;\\n    int32 enum = 3;\\n}\\n',
  "SELECT structureToProtobufSchema('union Int8, value Array(Array(Int8))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    int32 union = 1;\\n    message Value\\n    {\\n        repeated int32 value = 1;\\n    }\\n    repeated Value value = 2;\\n}\\n',
  "SELECT structureToProtobufSchema('c Array(Array(Tuple(x Int8, y Array(Array(Int8)))))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message C\\n    {\\n        message C\\n        {\\n            int32 x = 1;\\n            message Y\\n            {\\n                repeated int32 y = 1;\\n            }\\n            repeated Y y = 2;\\n        }\\n        repeated C c = 1;\\n    }\\n    repeated C c = 1;\\n}\\n',
  "SELECT structureToProtobufSchema('abc Tuple(def Tuple(ghi Array(Array(Int8))))', 'M')":
    'syntax = "proto3";\\n\\nmessage M\\n{\\n    message Abc\\n    {\\n        message Def\\n        {\\n            message Ghi\\n            {\\n                repeated int32 ghi = 1;\\n            }\\n            repeated Ghi ghi = 1;\\n        }\\n        Def def = 1;\\n    }\\n    Abc abc = 1;\\n}\\n',
  "structureToProtobufSchema('column1 String, column2 UInt32')":
    'String\tsyntax = "proto3";\\n\\nmessage Message\\n{\\n    bytes column1 = 1;\\n    uint32 column2 = 2;\\n}\\n',
  "structureToProtobufSchema('a Int8', 'lower_case')":
    'String\tsyntax = "proto3";\\n\\nmessage Lower_case\\n{\\n    int32 a = 1;\\n}\\n',
}));

test('structureToCapnProtoSchema', () => checkAnswers({
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a_b Tuple(c_d Int8, e Tuple(f Int8)), `x.y` Array(Int8)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct X\\n    {\\n        y @0 : List(Int8);\\n    }\\n    x @0 : X;\\n    struct A\\n    {\\n        struct B\\n        {\\n            c_d @0 : Int8;\\n            struct E\\n            {\\n                f @0 : Int8;\\n            }\\n            e @1 : E;\\n        }\\n        b @0 : B;\\n    }\\n    a @1 : A;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('`n.a` Array(Int8), `n.b` Array(String), c Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    c @0 : Int8;\\n    struct N\\n    {\\n        a @0 : List(Int8);\\n        b @1 : List(Data);\\n    }\\n    n @1 : N;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('`n.a` Array(Tuple(x Int8)), `n.b.c` String', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct N\\n    {\\n        struct A\\n        {\\n            x @0 : Int8;\\n        }\\n        a @0 : List(A);\\n        struct B\\n        {\\n            c @0 : Data;\\n        }\\n        b @1 : B;\\n    }\\n    n @0 : N;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Array(Array(Int8)), b Array(Array(Array(String))), c Array(Tuple(x Int8)), d Array(Nullable(Tuple(x Int8)))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a @0 : List(List(Int8));\\n    b @1 : List(List(List(Data)));\\n    struct C\\n    {\\n        x @0 : Int8;\\n    }\\n    c @2 : List(C);\\n    struct D\\n    {\\n    struct D\\n    {\\n        x @0 : Int8;\\n    }\\n        union\\n        {\\n            value @0 : D;\\n            null @1 : Void;\\n        }\\n    }\\n    d @3 : List(D);\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Map(FixedString(3), UInt8)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        struct Entry\\n        {\\n            key @0 : Data;\\n            value @1 : UInt8;\\n        }\\n        entries @0 : List(Entry);\\n    }\\n    a @0 : A;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Map(Date, UInt8), b Map(UInt16, UInt8), c Map(Enum8(\\'a\\'=1), UInt8), d Map(UUID,UInt8)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        struct Entry\\n        {\\n            key @0 : UInt16;\\n            value @1 : UInt8;\\n        }\\n        entries @0 : List(Entry);\\n    }\\n    a @0 : A;\\n    struct B\\n    {\\n        struct Entry\\n        {\\n            key @0 : UInt16;\\n            value @1 : UInt8;\\n        }\\n        entries @0 : List(Entry);\\n    }\\n    b @1 : B;\\n    struct C\\n    {\\n        struct Entry\\n        {\\n            enum Key\\n            {\\n                a @0;\\n            }\\n            key @0 : Key;\\n            value @1 : UInt8;\\n        }\\n        entries @0 : List(Entry);\\n    }\\n    c @2 : C;\\n    struct D\\n    {\\n        struct Entry\\n        {\\n            key @0 : Data;\\n            value @1 : UInt8;\\n        }\\n        entries @0 : List(Entry);\\n    }\\n    d @3 : D;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a LowCardinality(Nullable(String)), b Array(LowCardinality(Nullable(String)))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        union\\n        {\\n            value @0 : Data;\\n            null @1 : Void;\\n        }\\n    }\\n    a @0 : A;\\n    struct B\\n    {\\n        union\\n        {\\n            value @0 : Data;\\n            null @1 : Void;\\n        }\\n    }\\n    b @1 : List(B);\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Tuple(Int8), b Tuple(Int8, Tuple(Int8, Tuple(z Int8))), c Tuple(a_b Int8)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        e1 @0 : Int8;\\n    }\\n    a @0 : A;\\n    struct B\\n    {\\n        e1 @0 : Int8;\\n        struct E2\\n        {\\n            e1 @0 : Int8;\\n            struct E2\\n            {\\n                z @0 : Int8;\\n            }\\n            e2 @1 : E2;\\n        }\\n        e2 @1 : E2;\\n    }\\n    b @1 : B;\\n    struct C\\n    {\\n        a_b @0 : Int8;\\n    }\\n    c @2 : C;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Enum8(\\'x\\'=1,\\'y\\'=5,\\'Z\\'=-1), b Enum16(\\'a b\\'=0, \\'c\\'=1), c Array(Enum8(\\'q\\'=1))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    enum A\\n    {\\n        Z @0;\\n        x @1;\\n        y @2;\\n    }\\n    a @0 : A;\\n    enum B\\n    {\\n        a b @0;\\n        c @1;\\n    }\\n    b @1 : B;\\n    enum C\\n    {\\n        q @0;\\n    }\\n    c @2 : List(C);\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Nullable(Enum8(\\'x\\'=1)), b Nullable(FixedString(2)), c Nullable(DateTime64(3))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n    enum A\\n    {\\n        x @0;\\n    }\\n        union\\n        {\\n            value @0 : A;\\n            null @1 : Void;\\n        }\\n    }\\n    a @0 : A;\\n    struct B\\n    {\\n        union\\n        {\\n            value @0 : Data;\\n            null @1 : Void;\\n        }\\n    }\\n    b @1 : B;\\n    struct C\\n    {\\n        union\\n        {\\n            value @0 : Int64;\\n            null @1 : Void;\\n        }\\n    }\\n    c @2 : C;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a DateTime(\\'UTC\\'), b DateTime64(9,\\'UTC\\'), c Decimal32(2), d Date DEFAULT today(), e Int64 COMMENT \\'x\\' CODEC(ZSTD)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a @0 : UInt32;\\n    b @1 : Int64;\\n    c @2 : Int32;\\n    d @3 : UInt16;\\n    e @4 : Int64;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Int16, b UInt16, c Int32, d UInt32, e Int64, f UInt64, g Float32, h Int8, i Decimal256(3), j Int256, k UInt128', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a @0 : Int16;\\n    b @1 : UInt16;\\n    c @2 : Int32;\\n    d @3 : UInt32;\\n    e @4 : Int64;\\n    f @5 : UInt64;\\n    g @6 : Float32;\\n    h @7 : Int8;\\n    i @8 : Data;\\n    j @9 : Data;\\n    k @10 : Data;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Bool, b Array(Bool), c Array(UInt8)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a @0 : Bool;\\n    b @1 : List(Bool);\\n    c @2 : List(UInt8);\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Nested(x Int8, y String)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        x @0 : List(Int8);\\n        y @1 : List(Data);\\n    }\\n    a @0 : A;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Nested(x Int8, y_z Array(String)), b Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    b @0 : Int8;\\n    struct A\\n    {\\n        x @0 : List(Int8);\\n        struct Y\\n        {\\n            z @0 : List(List(Data));\\n        }\\n        y @1 : Y;\\n    }\\n    a @1 : A;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Point', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct A\\n    {\\n        e1 @0 : Float64;\\n        e2 @1 : Float64;\\n    }\\n    a @0 : A;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a SimpleAggregateFunction(sum, UInt64)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a @0 : UInt64;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('`a``b` Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    a`b @0 : Int8;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('message Int8, struct Int8, enum Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    message @0 : Int8;\\n    struct @1 : Int8;\\n    enum @2 : Int8;\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('union Int8, value Array(Array(Int8))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    union @0 : Int8;\\n    value @1 : List(List(Int8));\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('c Array(Array(Tuple(x Int8, y Array(Array(Int8)))))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct C\\n    {\\n        x @0 : Int8;\\n        y @1 : List(List(Int8));\\n    }\\n    c @0 : List(List(C));\\n}\\n',
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('abc Tuple(def Tuple(ghi Array(Array(Int8))))', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    'ID\\n\\nstruct M\\n{\\n    struct Abc\\n    {\\n        struct Def\\n        {\\n            ghi @0 : List(List(Int8));\\n        }\\n        def @0 : Def;\\n    }\\n    abc @0 : Abc;\\n}\\n',
}));

test('schema-functions errors', () => checkErrors({
  "SELECT structureToProtobufSchema('a_b Int8, D UInt8, `x y` Int8, a_b_c String, _z Int8, aB Int8, `1a` Int8', 'M')":
    ['BAD_ARGUMENTS', "Format Protobuf doesn't support field names that starts with a digit: '1a'"],
  "SELECT structureToProtobufSchema('a Map(String, Array(Int8)), b Map(LowCardinality(String), Map(String, UInt8)), c Map(UInt64, Tuple(x Int8)), d Map(Int8, Nullable(String))', 'M')":
    ['BAD_ARGUMENTS', 'Type Map(LowCardinality(String), Map(String, UInt8)) is not supported for conversion into Map key in Protobuf schema'],
  "SELECT structureToProtobufSchema('a Map(Date, UInt8), b Map(UInt16, UInt8), c Map(Enum8(\\'a\\'=1), UInt8), d Map(UUID,UInt8)', 'M')":
    ['BAD_ARGUMENTS', "Type Map(Enum8('a' = 1), UInt8) is not supported for conversion into Map key in Protobuf schema"],
  "SELECT structureToProtobufSchema('a Nothing', 'M')":
    ['BAD_ARGUMENTS', 'Type Nothing is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a Nullable(Nothing)', 'M')":
    ['BAD_ARGUMENTS', 'Type Nothing is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a AggregateFunction(sum, UInt64)', 'M')":
    ['BAD_ARGUMENTS', 'Type AggregateFunction(sum, UInt64) is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a Variant(UInt8, String)', 'M')":
    ['BAD_ARGUMENTS', 'Type Variant(String, UInt8) is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a Dynamic', 'M')":
    ['BAD_ARGUMENTS', 'Type Dynamic is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a Time64(3)', 'M')":
    ['BAD_ARGUMENTS', 'Type Time64(3) is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('a Int8, a Int8', 'M')":
    ['ILLEGAL_COLUMN', 'Cannot add column a: column with this name already exists'],
  "SELECT structureToProtobufSchema('a Int8,', 'M')": ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "SELECT structureToProtobufSchema('a Int8 b', 'M')": ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "SELECT structureToProtobufSchema('a Array(Nothing)', 'M')":
    ['BAD_ARGUMENTS', 'Type Nothing is not supported for conversion into Protobuf schema'],
  "SELECT structureToProtobufSchema('`` Int8', 'M')": ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "structureToProtobufSchema('')": ['SYNTAX_ERROR', 'Empty query (columns declaration list)'],
  "structureToProtobufSchema('a')": ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  'structureToProtobufSchema(1)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type UInt8 of the first argument of function structureToProtobufSchema, expected constant string'],
  'structureToProtobufSchema(NULL)':
    ['ILLEGAL_TYPE_OF_ARGUMENT', 'Illegal type Nullable(Nothing) of the first argument of function structureToProtobufSchema, expected constant string'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a_b Int8, D UInt8, `x y` Int8, a_b_c String, _z Int8, aB Int8, `1a` Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', "Format CapnProto doesn't support field names that starts with a digit: '1a'"],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Nothing', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Nothing'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Nullable(Nothing)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Nothing'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a AggregateFunction(sum, UInt64)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type AggregateFunction(sum, UInt64)'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Variant(UInt8, String)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Variant(String, UInt8)'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Dynamic', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Dynamic'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Time64(3)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Time64(3)'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Int8, a Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['ILLEGAL_COLUMN', 'Cannot add column a: column with this name already exists'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Int8,', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Int8 b', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('a Array(Nothing)', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['BAD_ARGUMENTS', 'CapnProto type name is not found for type Nothing'],
  "SELECT replaceRegexpOne(structureToCapnProtoSchema('`` Int8', 'M'), '^@0x[89a-f][0-9a-f]{15};', 'ID')":
    ['SYNTAX_ERROR', 'Syntax error (columns declaration list): '],
  "structureToCapnProtoSchema('')": ['SYNTAX_ERROR', 'Empty query (columns declaration list)'],
  "structureToCapnProtoSchema(materialize('a Int8'))":
    ['ILLEGAL_COLUMN', 'Argument at index 0 for function structureToCapnProtoSchema must be constant'],
  "structureToCapnProtoSchema('a Int8', 'M', 1)":
    ['NUMBER_OF_ARGUMENTS_DOESNT_MATCH', "Number of arguments for function structureToCapnProtoSchema doesn't match: passed 3, expected 1 or 2"],
}));
