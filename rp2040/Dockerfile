FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential ca-certificates cmake gcc-arm-none-eabi git \
        libnewlib-arm-none-eabi libstdc++-arm-none-eabi-dev ninja-build python3 \
    && rm -rf /var/lib/apt/lists/*

RUN git clone --branch 2.2.0 --depth 1 https://github.com/raspberrypi/pico-sdk.git /opt/pico-sdk \
    && git -C /opt/pico-sdk submodule update --init --depth 1 lib/tinyusb \
    && git clone --branch 2.2.0 --depth 1 https://github.com/raspberrypi/picotool.git /opt/picotool \
    && cmake -S /opt/picotool -B /tmp/picotool -G Ninja -DPICO_SDK_PATH=/opt/pico-sdk -DPICOTOOL_NO_LIBUSB=1 \
    && cmake --build /tmp/picotool \
    && cmake --install /tmp/picotool \
    && rm -rf /tmp/picotool /opt/picotool

ENV PICO_SDK_PATH=/opt/pico-sdk
