// switch-view's `Ui` over C (src/ffi.rs): JSON in and out, UTF-8 with its length. What's returned is
// given back with switch_view_free_text. One Ui is used from one thread.
#ifndef SWITCH_VIEW_H
#define SWITCH_VIEW_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef struct {
  uint8_t *ptr;
  size_t len;
} SwitchViewText;

void switch_view_free_text(SwitchViewText text);

void *switch_view_new(const uint8_t *env, size_t len);
void switch_view_free(void *ui);
void switch_view_env(void *ui, const uint8_t *env, size_t len);

SwitchViewText switch_view_load(void *ui, const uint8_t *messages, size_t len);
SwitchViewText switch_view_data(void *ui, const uint8_t *path, size_t path_len, const uint8_t *value, size_t value_len);
SwitchViewText switch_view_state(void *ui, const uint8_t *values, size_t len);

uint64_t switch_view_rev(void *ui);
SwitchViewText switch_view_view(void *ui);
bool switch_view_empty(void *ui);
SwitchViewText switch_view_meta(void *ui);

SwitchViewText switch_view_event(void *ui, const uint8_t *view, size_t view_len, const uint8_t *event, size_t len);
SwitchViewText switch_view_settled(void *ui, const uint8_t *call, size_t call_len, bool ok, const uint8_t *got, size_t len);
SwitchViewText switch_view_answered(void *ui, const uint8_t *call, size_t call_len, bool yes, const uint8_t *why, size_t why_len);
void switch_view_fixing(void *ui, const uint8_t *node, size_t node_len, bool fixing);

double switch_view_wake(void *ui);
SwitchViewText switch_view_tick(void *ui, double now);

SwitchViewText switch_view_canvas(void *ui, const uint8_t *view, size_t view_len, const uint8_t *frame, size_t len);
SwitchViewText switch_view_shader(void *ui, const uint8_t *view, size_t view_len, const uint8_t *frame, size_t len);

SwitchViewText switch_view_sample(bool opened);

#endif
