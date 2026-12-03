package main

import (
	"context"
	"fmt"
	"runtime"
	"unsafe"

	"github.com/go-ole/go-ole"
	"github.com/saltosystems/winrt-go"
	"github.com/saltosystems/winrt-go/windows/foundation"
	"golang.org/x/sys/windows"
)

var (
	combase        = windows.NewLazySystemDLL("combase.dll")
	roInitialize   = combase.NewProc("RoInitialize")
	roUninitialize = combase.NewProc("RoUninitialize")
)

func initWinRT() (func(), error) {
	runtime.LockOSThread()
	hr, _, _ := roInitialize.Call(1)
	if int32(hr) < 0 {
		runtime.UnlockOSThread()
		return nil, fmt.Errorf("initialize Windows Runtime: 0x%08x", uint32(hr))
	}
	return func() {
		roUninitialize.Call()
		runtime.UnlockOSThread()
	}, nil
}

func awaitWinRT(ctx context.Context, op *foundation.IAsyncOperation, signature string) (unsafe.Pointer, error) {
	defer op.Release()
	done := make(chan foundation.AsyncStatus, 1)
	iid := winrt.ParameterizedInstanceGUID(foundation.GUIDAsyncOperationCompletedHandler, signature)
	handler := foundation.NewAsyncOperationCompletedHandler(ole.NewGUID(iid), func(_ *foundation.AsyncOperationCompletedHandler, _ *foundation.IAsyncOperation, status foundation.AsyncStatus) {
		done <- status
	})
	defer handler.Release()
	if err := op.SetCompleted(handler); err != nil {
		return nil, err
	}
	select {
	case <-done:
		return op.GetResults()
	case <-ctx.Done():
		var info *foundation.IAsyncInfo
		if err := op.PutQueryInterface(ole.NewGUID(foundation.GUIDIAsyncInfo), &info); err == nil {
			defer info.Release()
			_ = info.Cancel()
		}
		return nil, ctx.Err()
	}
}
