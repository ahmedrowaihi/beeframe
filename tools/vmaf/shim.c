#include <stdlib.h>
#include <string.h>
#include <libvmaf/libvmaf.h>
#include <emscripten/emscripten.h>

typedef struct {
  VmafContext *vmaf;
  VmafModel *model;
  unsigned w, h, index;
  uint8_t *ref, *dist;
} Scorer;

static void copy_in(VmafPicture *pic, const uint8_t *src) {
  for (int p = 0; p < 3; p++) {
    unsigned pw = pic->w[p], ph = pic->h[p];
    uint8_t *dst = pic->data[p];
    for (unsigned y = 0; y < ph; y++, src += pw, dst += pic->stride[p]) memcpy(dst, src, pw);
  }
}

static const char *const FEATURES[] = { "psnr", "float_ssim", "float_ms_ssim" };

EMSCRIPTEN_KEEPALIVE Scorer *scorer_open(unsigned w, unsigned h, const char *model_version, unsigned threads, unsigned subsample, unsigned features) {
  Scorer *s = calloc(1, sizeof *s);
  VmafConfiguration cfg = { .log_level = VMAF_LOG_LEVEL_NONE, .n_threads = threads, .n_subsample = subsample };
  VmafModelConfig mcfg = { .flags = VMAF_MODEL_FLAGS_DEFAULT };
  if (vmaf_init(&s->vmaf, cfg)) { free(s); return NULL; }
  if (vmaf_model_load(&s->model, &mcfg, model_version)) { vmaf_close(s->vmaf); free(s); return NULL; }
  if (vmaf_use_features_from_model(s->vmaf, s->model)) { vmaf_model_destroy(s->model); vmaf_close(s->vmaf); free(s); return NULL; }
  for (unsigned f = 0; f < sizeof FEATURES / sizeof *FEATURES; f++) {
    if ((features & (1u << f)) && vmaf_use_feature(s->vmaf, FEATURES[f], NULL)) { vmaf_model_destroy(s->model); vmaf_close(s->vmaf); free(s); return NULL; }
  }
  VmafPictureConfiguration pool = { .pic_params = { .w = w, .h = h, .bpc = 8, .pix_fmt = VMAF_PIX_FMT_YUV420P }, .pic_cnt = 2 * (threads + 2) };
  if (vmaf_preallocate_pictures(s->vmaf, pool)) { vmaf_model_destroy(s->model); vmaf_close(s->vmaf); free(s); return NULL; }
  s->w = w; s->h = h;
  size_t n = (size_t)w * h + 2 * (size_t)((w + 1) / 2) * ((h + 1) / 2);
  s->ref = malloc(n); s->dist = malloc(n);
  return s;
}

EMSCRIPTEN_KEEPALIVE uint8_t *scorer_ref(Scorer *s) { return s->ref; }
EMSCRIPTEN_KEEPALIVE uint8_t *scorer_dist(Scorer *s) { return s->dist; }

EMSCRIPTEN_KEEPALIVE int scorer_push(Scorer *s) {
  VmafPicture r, d;
  if (vmaf_fetch_preallocated_picture(s->vmaf, &r)) return -1;
  if (vmaf_fetch_preallocated_picture(s->vmaf, &d)) { vmaf_picture_unref(&r); return -1; }
  copy_in(&r, s->ref); copy_in(&d, s->dist);
  return vmaf_read_pictures(s->vmaf, &r, &d, s->index++);
}

EMSCRIPTEN_KEEPALIVE int scorer_flush(Scorer *s) { return vmaf_read_pictures(s->vmaf, NULL, NULL, 0); }

EMSCRIPTEN_KEEPALIVE double scorer_at(Scorer *s, unsigned index) {
  double score;
  return vmaf_score_at_index(s->vmaf, s->model, &score, index) ? -1 : score;
}

EMSCRIPTEN_KEEPALIVE double scorer_feature_at(Scorer *s, const char *name, unsigned index) {
  double score;
  return vmaf_feature_score_at_index(s->vmaf, name, &score, index) ? -1 : score;
}

EMSCRIPTEN_KEEPALIVE void scorer_close(Scorer *s) {
  vmaf_model_destroy(s->model); vmaf_close(s->vmaf);
  free(s->ref); free(s->dist); free(s);
}
