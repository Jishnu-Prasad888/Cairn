package onnx

import (
	"math"
	"math/rand"
	"testing"
)

func randTensor(r *rand.Rand, shape ...int) *Tensor {
	t := newTensor(shape...)
	for i := range t.Data {
		t.Data[i] = r.Float32()*2 - 1
	}
	return t
}

// convGEMM must produce what the direct convolution does, for every shape the
// models use: 1×1 and 3×3 kernels, strides, padding, dilation, odd sizes, and
// output-channel counts that are not a multiple of four.
func TestConvGEMMMatchesDirect(t *testing.T) {
	r := rand.New(rand.NewSource(1))
	cases := []struct {
		n, c, h, w, m, kh, kw int
		st, pad, dil          []int
	}{
		{1, 3, 17, 13, 8, 3, 3, []int{1, 1}, []int{1, 1, 1, 1}, []int{1, 1}},
		{1, 3, 17, 13, 6, 3, 3, []int{2, 2}, []int{1, 1, 1, 1}, []int{1, 1}},
		{2, 5, 9, 11, 7, 1, 1, []int{1, 1}, []int{0, 0, 0, 0}, []int{1, 1}},
		{1, 4, 8, 8, 5, 1, 1, []int{2, 2}, []int{0, 0, 0, 0}, []int{1, 1}},
		{1, 4, 12, 12, 9, 3, 3, []int{1, 1}, []int{2, 2, 2, 2}, []int{2, 2}},
		{1, 2, 7, 7, 4, 7, 7, []int{1, 1}, []int{3, 3, 3, 3}, []int{1, 1}},
		{1, 3, 10, 6, 3, 2, 3, []int{2, 1}, []int{0, 1, 1, 0}, []int{1, 1}},
	}
	for i, tc := range cases {
		x := randTensor(r, tc.n, tc.c, tc.h, tc.w)
		w := randTensor(r, tc.m, tc.c, tc.kh, tc.kw)
		bias := randTensor(r, tc.m)
		oh := (tc.h+tc.pad[0]+tc.pad[2]-tc.dil[0]*(tc.kh-1)-1)/tc.st[0] + 1
		ow := (tc.w+tc.pad[1]+tc.pad[3]-tc.dil[1]*(tc.kw-1)-1)/tc.st[1] + 1
		for _, b := range []*Tensor{bias, nil} {
			want := convDirect(x, w, b, 1, oh, ow, tc.st, tc.pad, tc.dil)
			got := convGEMM(x, w, b, oh, ow, tc.st, tc.pad, tc.dil)
			if len(got.Data) != len(want.Data) {
				t.Fatalf("case %d: %d values, want %d", i, len(got.Data), len(want.Data))
			}
			for j := range want.Data {
				if math.Abs(float64(got.Data[j]-want.Data[j])) > 1e-4 {
					t.Fatalf("case %d (bias %v): value %d = %v, want %v", i, b != nil, j, got.Data[j], want.Data[j])
				}
			}
		}
	}
}
