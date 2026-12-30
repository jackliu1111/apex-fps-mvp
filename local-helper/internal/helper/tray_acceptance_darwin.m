//go:build darwin && cgo && desktop_menu && tray_acceptance

#import <AppKit/AppKit.h>
#import <string.h>

// Drive the menu attached by the production AppKit controller. No accessibility
// permission, synthetic pointer event, global key or foreground window needed.
char *apexTestMenu(int parent, int action) {
    __block char *reply = NULL;
    dispatch_sync(dispatch_get_main_queue(), ^{
        @autoreleasepool {
            NSMenu *menu = [(id)NSApp.delegate menu];
            if (!menu) return;
            // A hidden menu has no mouse-down event to request this refresh.
            [menu.delegate menuNeedsUpdate:menu];
            [menu update];
            if (parent >= 0) {
                if (parent >= menu.numberOfItems) return;
                menu = [menu itemAtIndex:parent].submenu;
                if (!menu) return;
                [menu update];
            }
            NSMutableArray *titles = [NSMutableArray array];
            for (NSMenuItem *item in menu.itemArray) {
                [titles addObject:item.isSeparatorItem ? @"" : item.title];
            }
            if (action >= 0) {
                if (action >= menu.numberOfItems) return;
                NSMenuItem *item = [menu itemAtIndex:action];
                if (!item.enabled || !item.action) return;
                [menu performActionForItemAtIndex:action];
            }
            NSData *data = [NSJSONSerialization dataWithJSONObject:titles options:0 error:NULL];
            if (!data) return;
            NSString *text = [[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] autorelease];
            reply = strdup(text.UTF8String);
        }
    });
    return reply;
}
