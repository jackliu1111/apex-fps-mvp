//go:build darwin && cgo && desktop_menu

#pragma once

#include <stdint.h>
#include <stdlib.h>

#define APEX_MENU_TAG_DISABLED (-1)
#define APEX_MENU_TAG_SUBMENU  (-2)
#define APEX_MENU_TAG_QUIT     (-3)

void apexMenuRun(uintptr_t handle, const char *tooltip);
void apexMenuStop(void);
void *apexMenuAdd(void *menu, const char *title, int tag);
void apexMenuMessage(const char *message);

extern void apexMenuPopulate(uintptr_t handle, void *menu);
extern void apexMenuAction(uintptr_t handle, int tag);
