#include "usb_darwin.h"
#include <stdlib.h>
#include <string.h>

struct bridge_usb_transfer {
    bool pending;
    IOReturn result;
    UInt32 actual;
    uint8_t data[4096];
};

static bool property_is(io_service_t service, CFStringRef key, int expected)
{
    CFTypeRef value = IORegistryEntryCreateCFProperty(service, key, NULL, 0);
    if (!value) return false;
    int actual;
    bool matches = CFGetTypeID(value) == CFNumberGetTypeID() &&
        CFNumberGetValue(value, kCFNumberIntType, &actual) && actual == expected;
    CFRelease(value);
    return matches;
}

static bool property_string(io_service_t service, CFStringRef key, char *buffer, size_t size)
{
    CFTypeRef value = IORegistryEntryCreateCFProperty(service, key, NULL, 0);
    if (!value) return false;
    bool found = CFGetTypeID(value) == CFStringGetTypeID() &&
        CFStringGetCString(value, buffer, (CFIndex)size, kCFStringEncodingUTF8);
    CFRelease(value);
    return found;
}

IOReturn bridge_usb_list(io_iterator_t *iterator)
{
    return IOServiceGetMatchingServices(kIOMainPortDefault, IOServiceMatching("IOUSBHostInterface"), iterator);
}

int bridge_usb_next(io_iterator_t iterator, bridge_usb_device *device)
{
    io_service_t service;
    while ((service = IOIteratorNext(iterator))) {
        const bool esp32 = property_is(service, CFSTR("idVendor"), 0x303a) &&
            property_is(service, CFSTR("idProduct"), 0x4001);
        const bool rp2040 = property_is(service, CFSTR("idVendor"), 0xcafe) &&
            property_is(service, CFSTR("idProduct"), 0x4030);
        bool matches = (esp32 || rp2040) &&
            property_is(service, CFSTR("bInterfaceClass"), 0xff) &&
            property_is(service, CFSTR("bInterfaceSubClass"), 0x42) &&
            property_is(service, CFSTR("bInterfaceProtocol"), 1) &&
            property_string(service, CFSTR("USB Serial Number"), device->serial, sizeof(device->serial)) &&
            IORegistryEntryGetRegistryEntryID(service, &device->registry_id) == kIOReturnSuccess;
        if (matches) {
            device->sample_rate = rp2040 ? 16000 : 48000;
            device->name[0] = '\0';
            property_string(service, CFSTR("USB Product Name"), device->name, sizeof(device->name));
        }
        IOObjectRelease(service);
        if (matches) return 1;
    }
    return 0;
}

IOReturn bridge_usb_open(uint64_t registry_id, bridge_usb_link *link)
{
    io_service_t service = IOServiceGetMatchingService(kIOMainPortDefault, IORegistryEntryIDMatching(registry_id));
    if (!service) return kIOReturnNoDevice;
    IOCFPlugInInterface **plugin = NULL;
    SInt32 score;
    IOReturn result = IOCreatePlugInInterfaceForService(service, kIOUSBInterfaceUserClientTypeID,
        kIOCFPlugInInterfaceID, &plugin, &score);
    IOObjectRelease(service);
    if (result != kIOReturnSuccess) return result;
    HRESULT query = (*plugin)->QueryInterface(plugin, CFUUIDGetUUIDBytes(kIOUSBInterfaceInterfaceID500),
        (void **)&link->interface);
    IODestroyPlugInInterface(plugin);
    if (query != S_OK) return kIOReturnUnsupported;

    IOUSBInterfaceInterface500 **interface = link->interface;
    result = (*interface)->USBInterfaceOpen(interface);
    if (result != kIOReturnSuccess) {
        (*interface)->Release(interface);
        return result;
    }
    UInt8 endpoints;
    result = (*interface)->GetInterfaceNumber(interface, &link->number);
    if (result == kIOReturnSuccess) result = (*interface)->GetNumEndpoints(interface, &endpoints);
    if (result == kIOReturnSuccess) {
        for (UInt8 pipe = 1; pipe <= endpoints; ++pipe) {
            UInt8 direction, number, type, interval;
            UInt16 packet;
            result = (*interface)->GetPipeProperties(interface, pipe, &direction, &number, &type, &packet, &interval);
            if (result != kIOReturnSuccess) break;
            if (direction == kUSBOut && type == kUSBBulk) {
                link->output = pipe;
                result = (*interface)->CreateInterfaceAsyncEventSource(interface, &link->events);
                if (result != kIOReturnSuccess) break;
                link->bulk = calloc(1, sizeof(*link->bulk));
                if (link->bulk) return kIOReturnSuccess;
                result = kIOReturnNoMemory;
                break;
            }
        }
    }
    bridge_usb_close(link);
    return result == kIOReturnSuccess ? kIOReturnNotFound : result;
}

void bridge_usb_close(bridge_usb_link *link)
{
    if (link->events) {
        CFRunLoopSourceInvalidate(link->events);
        CFRelease(link->events);
    }
    (*link->interface)->USBInterfaceClose(link->interface);
    (*link->interface)->Release(link->interface);
    free(link->bulk);
}

IOReturn bridge_usb_control(const bridge_usb_link *link, UInt8 type, UInt8 request, UInt16 value,
                           void *data, UInt16 size, UInt32 *actual)
{
    IOUSBDevRequestTO req = { .bmRequestType = type, .bRequest = request, .wValue = value, .wIndex = link->number,
        .wLength = size, .pData = data, .noDataTimeout = 2000, .completionTimeout = 2000 };
    IOReturn result = (*link->interface)->ControlRequestTO(link->interface, 0, &req);
    *actual = req.wLenDone;
    return result;
}

static void bulk_completed(void *ref, IOReturn result, void *actual)
{
    struct bridge_usb_transfer *transfer = ref;
    transfer->result = result;
    transfer->actual = (UInt32)(uintptr_t)actual;
    transfer->pending = false;
}

IOReturn bridge_usb_write(const bridge_usb_link *link, void *data, UInt32 size)
{
    struct bridge_usb_transfer *transfer = link->bulk;
    if (transfer->pending) return kIOReturnBusy;
    if (size > sizeof(transfer->data)) return kIOReturnBadArgument;

    memcpy(transfer->data, data, size);
    CFRunLoopRef loop = CFRunLoopGetCurrent();
    CFRunLoopAddSource(loop, link->events, kCFRunLoopDefaultMode);
    transfer->pending = true;
    IOReturn result = (*link->interface)->WritePipeAsyncTO(link->interface, link->output,
        transfer->data, size, 2000, 2000, bulk_completed, transfer);
    if (result == kIOReturnSuccess) {
        CFAbsoluteTime deadline = CFAbsoluteTimeGetCurrent() + 3;
        CFTimeInterval remaining;
        while (transfer->pending && (remaining = deadline - CFAbsoluteTimeGetCurrent()) > 0) {
            CFRunLoopRunInMode(kCFRunLoopDefaultMode, remaining, true);
        }
        if (transfer->pending) {
            (*link->interface)->AbortPipe(link->interface, link->output);
            result = kIOReturnTimeout;
        } else if (transfer->result != kIOReturnSuccess) {
            result = transfer->result;
        } else if (transfer->actual != size) {
            result = kIOReturnUnderrun;
        }
    } else {
        transfer->pending = false;
    }
    CFRunLoopRemoveSource(loop, link->events, kCFRunLoopDefaultMode);
    return result;
}
