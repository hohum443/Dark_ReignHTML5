@echo off
@if "%1"=="" goto err

echo ----
echo -    Please make sure you have entered the correct path to your
echo -    Dark Reign directory! Failure to do so may result
echo -    in weird things happening!
echo -    This batch file assumes you have entered the directory name
echo -    in the following format:
echo -    gorepack c:\"program files"\activision\"dark reign"
echo -    Again, make sure this batch file points to this directory.
echo ----

pause

echo ----
echo - The batch file will now begin to copy files.
echo - Please note that the scenario it installs is a multiplayer
echo - only scenario, and will appear in the Construction Kit
echo - in the multiplayer maps section.
echo -
echo - Please read 4narc.txt for more information on the
echo - 4narc scenario.
echo ----

pause

@if not exist %1\dark\addon\nul goto makedir

:go

@md %1\dark\addon\gorepack

@copy gorepack.ftg %1\dark\addon\gorepack

@md %1\dark\scenario\multi\4narc

@copy 4narc.map %1\dark\scenario\multi\4narc

@copy 4narc.scn %1\dark\scenario\multi\4narc

@copy tactics.mm %1\dark\scenario\multi\4narc

@copy tactics.pcx %1\dark\scenario\multi\4narc

@copy packman.cfg %1\dark\scenario\multi\4narc

@copy mlstring.cfg %1\dark\scenario\multi\4narc

@copy gorepack.cfg %1\dark\addon\gorepack



goto success

:success

echo -
echo -    That's it!
echo -
goto end

:err

echo /--------------------------------------------------------------------\
echo -    Please enter the directory in which you installed Dark Reign.   -
echo -                                                                    -
echo -    eg: gorepack c:\"program files"\activision\"dark reign"            -
echo \--------------------------------------------------------------------/
pause
goto end

:makedir

@md %1\dark\addon

goto go

:end

