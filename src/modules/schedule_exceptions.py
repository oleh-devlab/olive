class ScheduleValidationError(Exception):
    """Exception raised for validation errors in schedule tasks."""


class ScheduleLimitError(ScheduleValidationError):
    """The user already has as many items of a kind as they may."""


class ScheduleItemNotFoundError(ValueError):
    """No item with that id. A `ValueError`, which is what the provider raised for it before."""


class ScheduleConflictError(Exception):
    """
    An edit changes what was changed since the one asking read the item.

    Holds the item as it is now (`item`, in the shape it is stored in) and the
    fields both sides changed (`fields`), for whoever asked to show before they
    decide again.
    """

    def __init__(self, message: str, item: dict, fields: list[str]):
        super().__init__(message)
        self.item = item
        self.fields = fields
