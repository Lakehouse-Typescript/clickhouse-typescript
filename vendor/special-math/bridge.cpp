#include "src/__support/math/log.h"
#include "src/__support/math/sin.h"

extern "C" double ch_log(double x) { return LIBC_NAMESPACE::math::log(x); }
extern "C" double ch_sin(double x) { return LIBC_NAMESPACE::math::sin(x); }
