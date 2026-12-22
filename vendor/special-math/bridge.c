#include <math.h>

extern double cr_lgamma(double, int *);
extern double cr_tgamma(double);

double ch_lgamma(double x) {
  if (x < 0.0 && x == floor(x)) return NAN;
  int sign;
  return cr_lgamma(x, &sign);
}

double ch_tgamma(double x) {
  if (x == -INFINITY) return NAN;
  return cr_tgamma(x);
}

// WebAssembly does not expose floating-point exception flags.
int feraiseexcept(int flags) {
  (void)flags;
  return 0;
}
