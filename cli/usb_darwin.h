#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOCFPlugIn.h>
#include <IOKit/usb/IOUSBLib.h>

typedef struct {
    uint64_t registry_id;
    uint16_t sample_rate;
    char serial[64];
    char name[96];
} bridge_usb_device;

typedef struct {
    IOUSBInterfaceInterface500 **interface;
    CFRunLoopSourceRef events;
    struct bridge_usb_transfer *bulk;
    UInt8 number;
    UInt8 output;
} bridge_usb_link;

IOReturn bridge_usb_list(io_iterator_t *iterator);
int bridge_usb_next(io_iterator_t iterator, bridge_usb_device *device);
IOReturn bridge_usb_open(uint64_t registry_id, bridge_usb_link *link);
void bridge_usb_close(bridge_usb_link *link);
IOReturn bridge_usb_control(const bridge_usb_link *link, UInt8 type, UInt8 request, UInt16 value,
                           void *data, UInt16 size, UInt32 *actual);
IOReturn bridge_usb_write(const bridge_usb_link *link, void *data, UInt32 size);
