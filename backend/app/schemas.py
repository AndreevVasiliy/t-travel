from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator


class Customer(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    email: str = Field(min_length=3, max_length=200)


class FlightRequest(BaseModel):
    from_: str = Field(alias="from", min_length=3)
    to: str = Field(min_length=3)
    date: str
    passengers: int = Field(ge=1, le=9)

    model_config = ConfigDict(populate_by_name=True)


class HotelRequest(BaseModel):
    city: str
    checkIn: str
    checkOut: str
    hotelId: str
    alternativeHotelIds: list[str] = Field(default_factory=list, max_length=3)

    @model_validator(mode="after")
    def validate_dates(self):
        if self.checkOut <= self.checkIn:
            raise ValueError("checkOut must be after checkIn")
        if len(set(self.alternativeHotelIds)) != len(self.alternativeHotelIds):
            raise ValueError("Duplicate alternative hotels")
        if self.hotelId in self.alternativeHotelIds:
            raise ValueError("Primary hotel cannot be an alternative")
        return self


class InsuranceRequest(BaseModel):
    plan: Literal["basic", "standard", "premium"]


class TransferRequest(BaseModel):
    from_: str = Field(alias="from")
    to: str

    model_config = ConfigDict(populate_by_name=True)


class TripRequest(BaseModel):
    customer: Customer
    flight: FlightRequest | None = None
    hotel: HotelRequest | None = None
    insurance: InsuranceRequest | None = None
    transfer: TransferRequest | None = None

    @model_validator(mode="after")
    def validate_components(self):
        if not any((self.flight, self.hotel, self.insurance, self.transfer)):
            raise ValueError("At least one booking component is required")
        return self


class FaultRequest(BaseModel):
    supplier: Literal["flight", "hotel", "insurance", "transfer"]
    mode: Literal["ok", "reject", "timeout", "error500", "ambiguous", "slow", "cancel_error"]
    count: int = Field(ge=-1)


class RetryRequest(BaseModel):
    pass
