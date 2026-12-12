# StickS3 accelerometer data

`bmi270-config.bin` is the 8,192-byte BMI270 initialization block from [Bosch Sensortec's sensor API](https://github.com/boschsensortec/BMI270_SensorAPI/blob/41129fcfe39c583ee5462d79195741945d51c1fe/bmi270.c). It is distributed under the [BSD 3-Clause license](BMI270-LICENSE.txt).

To regenerate it, download that revision of `bmi270.c` and run `python3 scripts/pack-sticks3-imu.py bmi270.c main/sticks3/bmi270-config.bin`.
