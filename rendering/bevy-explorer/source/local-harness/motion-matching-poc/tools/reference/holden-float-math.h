#ifdef __EMSCRIPTEN__
#include <cmath>
#include <cstdint>
#include <cstring>

// The reference desktop executable evaluates float trigonometry in double,
// then rounds to float. Reproduce its short cosine approximation for the
// bounded angles used by poses and trajectories. Wider arguments go through
// the platform library for full range reduction.
static inline float holden_trig(float angle, bool sine)
{
    const double x = std::fabs(static_cast<double>(angle));
    if (!sine && x < 1.0 / 128.0) return static_cast<float>(1.0 - x * x * 0.5);
    if (x > 8.0) return static_cast<float>(sine ? std::sin(static_cast<double>(angle)) : std::cos(x));

    constexpr double half_pi = 1.57079632679489661923;
    const int quadrant = static_cast<int>(x / half_pi + 0.5);
    const double r = x - quadrant * half_pi;
    const double z = r * r;
    double value;
    if (bool(quadrant & 1) != sine) {
        value = r + r*z*(-1.0/6.0 + z*(1.0/120.0 + z*(-1.0/5040.0 + z/362880.0)));
    } else {
        value = 1.0 + z*(-0.5 + z*(1.0/24.0 + z*(-1.0/720.0 + z*(1.0/40320.0 - z/3628800.0))));
    }
    const bool negative = bool((quadrant + (sine ? 0 : 1)) & 2) != (sine && std::signbit(angle));
    return static_cast<float>(negative ? -value : value);
}

static inline float holden_cosf(float x) { return holden_trig(x, false); }
static inline float holden_sinf(float x) { return holden_trig(x, true); }

static inline float holden_atan2f(float y, float x)
{
    return static_cast<float>(std::atan2(static_cast<double>(y), static_cast<double>(x)));
}
// The reference's float acos rounds each polynomial operation on Windows.
// Near a half turn that rounding can change the side taken by the quaternion spring.
// The rational approximation below is adapted from the ReactOS acosf implementation.
// https://github.com/reactos/reactos/blob/master/sdk/lib/crt/math/libm_sse2/acosf.c
//
// Copyright (c) 2002-2019 Advanced Micro Devices, Inc.
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
static inline float holden_fused(float a, float b, float c)
{
    return static_cast<float>(static_cast<double>(a) * b + c);
}

static inline float holden_acosf(float x)
{
    const float magnitude = std::fabs(x);
    if (!(magnitude < 1.0f) || magnitude < 0x1p-26f) {
        return static_cast<float>(std::acos(static_cast<double>(x)));
    }
    const bool transform = magnitude >= 0.5f;
    const float t = transform ? 0.5f * (1.0f - magnitude) : magnitude * magnitude;
    const float p = holden_fused(t, holden_fused(t, holden_fused(t,
        -0.003961374378484765f, -0.01338192889439258f), -0.05652986832018452f), 0.1841616069651007f);
    const float u = t * p / holden_fused(-0.8364112768542067f, t, 1.104969615245203f);
    constexpr double half_pi = 1.57079632679489661923;
    constexpr double half_pi_tail = 6.123233995736766e-17;
    if (!transform) return static_cast<float>(half_pi - (x - (half_pi_tail - x * u)));

    const float root = std::sqrt(t);
    if (x < 0) return static_cast<float>(2 * half_pi - 2 * (root + (root * u - half_pi_tail)));

    std::uint32_t root_bits;
    std::memcpy(&root_bits, &root, sizeof(root_bits));
    root_bits &= 0xffff0000;
    float high;
    std::memcpy(&high, &root_bits, sizeof(high));
    const float correction = holden_fused(-high, high, t) / (high + root);
    return 2 * high + holden_fused(2 * root, u, 2 * correction);
}
#define cosf holden_cosf
#define sinf holden_sinf
#define acosf holden_acosf
#define atan2f holden_atan2f
#endif
