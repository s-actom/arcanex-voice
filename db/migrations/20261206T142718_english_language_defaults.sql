-- Set the language of future agents and menus when an insert omits it.
alter table agents alter column language set default 'en';
alter table ivr_menus alter column language set default 'en';
