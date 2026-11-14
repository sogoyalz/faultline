"""Minimal Freqtrade strategy used to exercise Freqtrade's order handling.

The strategy deliberately has no market logic: it signals an entry on every
candle and never exits. With max_open_trades set to 1, a correct bot holds
exactly one position. Any additional executed order is caused by Freqtrade's
order and error handling, which is what Faultline tests.
"""

from pandas import DataFrame

from freqtrade.strategy import IStrategy


class FaultlineProbe(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1m"
    minimal_roi = {"0": 100}
    stoploss = -0.99
    process_only_new_candles = False
    startup_candle_count = 0
    use_exit_signal = False

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        return dataframe

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe["enter_long"] = 1
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe["exit_long"] = 0
        return dataframe
