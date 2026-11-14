"""Freqtrade strategy that keeps trading, used to test behavior during outages.

It signals an entry on every candle and exits any trade held for three seconds,
so Freqtrade places orders throughout a run, including while market data is
frozen. Like FaultlineProbe, it has no market logic on purpose.
"""

from datetime import datetime

from pandas import DataFrame

from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy

HOLD_SECONDS = 3


class FaultlineCycle(IStrategy):
    INTERFACE_VERSION = 3
    timeframe = "1m"
    minimal_roi = {"0": 100}
    stoploss = -0.99
    process_only_new_candles = False
    startup_candle_count = 0
    use_exit_signal = True

    def populate_indicators(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        return dataframe

    def populate_entry_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe["enter_long"] = 1
        return dataframe

    def populate_exit_trend(self, dataframe: DataFrame, metadata: dict) -> DataFrame:
        dataframe["exit_long"] = 0
        return dataframe

    def custom_exit(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        **kwargs,
    ):
        if (current_time - trade.open_date_utc).total_seconds() >= HOLD_SECONDS:
            return "cycle"
        return None
